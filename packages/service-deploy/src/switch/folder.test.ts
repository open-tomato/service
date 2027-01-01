import type { FakeHost, FakeHostOptions, SeedContainer } from '../../tests/fake-host.js';
import type { Slot } from '../host-file.js';
import type { ContainerState } from './containers.js';

import { describe, expect, it } from 'vitest';

import { MODES } from '../../tests/fake-host-modes.js';
import { createFakeHost, FAKE_FOLDER, FAKE_SSH_HOST } from '../../tests/fake-host.js';
import { QUICK_TIMEOUT_MS, sftpListCommand, sftpListHooksCommand, sshFolderCommand } from '../commands.js';
import { hostFolderCommand, listFolderCommands, listHooksCommands } from '../host-commands.js';

import { readFolder } from './folder.js';

const SECRET = 'fake-token-abcd';
const CURRENT = 'compose.yaml';
const PREVIOUS = 'compose.previous.yaml';
const NEXT = 'compose.next.yaml';

const NO_CONNECTION = { exitCode: 255, stderr: `ssh: connect to host 192.0.2.10 port 22: ${SECRET}\n` } as const;
const REFUSED = { exitCode: 1, stderr: `permission denied ${SECRET}\n` } as const;

/** A host file as a deploy of `app` into `slot` writes it. */
function composeFile(slot: Slot | 'c', app = 'orders'): string {
  return `# service-deploy app=${app} tag=v1.4.0 slot=${slot} deploy=${app}-20261115-090000\nname: ${app}-${slot}\n# ${SECRET}\n`;
}

function pair(slot: Slot, state: ContainerState = 'running'): readonly SeedContainer[] {
  return ['serve', 'mcp'].map((role) => ({ role, slot, state }));
}

/** A host that runs slot a and has nothing left over. */
const IN_A: FakeHostOptions = { files: { [CURRENT]: composeFile('a') }, containers: pair('a') };

describe.each(MODES)('readFolder %s', (_mode, sshHost) => {
  const INPUT = { appId: 'orders', sshHost, root: '/srv/apps' } as const;
  const onHost = sshHost === undefined;
  const makeHost = (options: FakeHostOptions = {}) => createFakeHost({ ...options, onHost });

  async function read(host: FakeHost) {
    const reading = await readFolder(host.run, INPUT);
    expect(host.unscripted).toEqual([]);
    // Reading changes nothing, and no gap repeats what the host printed.
    expect(host.calls.map(({ program, stdin }) => `${program} ${stdin ?? ''}`).join('\n')).not.toMatch(/^(?:put|rename|rm|-mkdir)/m);
    expect(JSON.stringify(reading)).not.toContain(SECRET);
    if (onHost) {
      expect(host.calls.filter(({ program }) => !['ls', 'cat', 'docker'].includes(program))).toEqual([]);
      expect(JSON.stringify(reading)).not.toMatch(/ssh|sftp|package\.json/i);
    }
    for (const gap of reading.gaps) expect(gap).toEqual({ name: gap.name, status: 'gap', detail: expect.any(String), fix: expect.any(String) });
    return reading;
  }

  const readHost = (options: FakeHostOptions = {}) => read(makeHost(options));

  /** The only gap there is. */
  function onlyGap({ gaps }: Awaited<ReturnType<typeof read>>) {
    expect(gaps).toHaveLength(1);
    return gaps[0]!;
  }

  function idsOf(host: FakeHost, slot: Slot): string[] {
    return host.containers().filter((each) => each.slot === slot)
      .map(({ id }) => id)
      .sort();
  }

  describe('readFolder on a folder a switch can start from', () => {
    it('finds no slot and no gap before the first deploy', async () => {
      expect(await readHost()).toMatchObject({ slot: undefined, running: [], hooks: [], gaps: [] });
    });

    it.each(['a', 'b'] as const)('gives slot %s and the IDs of its running containers', async (slot) => {
      const host = makeHost({ files: { [CURRENT]: composeFile(slot) }, containers: pair(slot) });
      const reading = await read(host);

      expect({ ...reading, running: [...reading.running].sort() }).toMatchObject({ slot, running: idsOf(host, slot), hooks: [], gaps: [] });
      expect(reading.running).toHaveLength(2);
    });

    it('leaves a kept compose.previous.yaml and the stopped containers of the other slot alone', async () => {
      const host = makeHost({
        files: { [CURRENT]: composeFile('b'), [PREVIOUS]: composeFile('a') },
        containers: [...pair('a', 'exited'), ...pair('b')],
      });
      const { slot, running, gaps } = await read(host);

      expect({ slot, running: [...running].sort(), gaps }).toEqual({ slot: 'b', running: idsOf(host, 'b'), gaps: [] });
    });

    it.each([
      ['running', 1],
      ['restarting', 1],
      ['paused', 1],
      ['created', 0],
      ['removing', 0],
      ['exited', 0],
      ['dead', 0],
    ] as const)('counts a container that is %s as %d running', async (state, count) => {
      const { slot, running, gaps } = await readHost({ ...IN_A, containers: [{ role: 'serve', slot: 'a', state }] });

      expect({ slot, count: running.length, gaps }).toEqual({ slot: 'a', count, gaps: [] });
    });

    it('counts stopped containers without a compose.yaml as a first deploy', async () => {
      expect(await readHost({ containers: pair('a', 'exited') })).toMatchObject({ slot: undefined, running: [], hooks: [], gaps: [] });
    });
  });

  describe('what the check step reports', () => {
    it('has an ok line for the folder, its files and no unfinished deploy, and the listing', async () => {
      const { findings, listing } = await readHost(IN_A);

      expect(findings.map(({ name, status }) => `${name}: ${status}`)).toEqual([
        'app-folder: ok',
        'env-file: ok',
        'compose-override: ok',
        'unfinished-deploy: ok',
      ]);
      expect(listing?.has(CURRENT)).toBe(true);
    });

    it('has each gap in the place of its ok line', async () => {
      const { findings, gaps } = await readHost({ ...IN_A, files: { ...IN_A.files, [NEXT]: composeFile('b') } });

      expect(gaps.map(({ name }) => name)).toEqual(['unfinished-deploy']);
      expect(findings.map(({ name, status }) => `${name}: ${status}`)).toEqual([
        'app-folder: ok',
        'env-file: ok',
        'compose-override: ok',
        'unfinished-deploy: gap',
      ]);
    });
  });

  describe('the hooks', () => {
    it.each([
      [['pre-switch']],
      [['start']],
      [['pre-switch', 'start']],
      [[]],
    ])('gives %j', async (hooks) => {
      expect(await readHost({ ...IN_A, hooks })).toMatchObject({ hooks, gaps: [] });
    });

    it('leaves out a file that is no hook of a switch', async () => {
      expect(await readHost({ ...IN_A, hooks: ['start', 'start.sample', 'post-switch'] })).toMatchObject({ hooks: ['start'], gaps: [] });
    });

    it.each([
      ['cannot be listed', REFUSED],
      ['is a file', onHost
        ? { exitCode: 2, stderr: `ls: cannot access '${FAKE_FOLDER}/hooks/': Not a directory\n` }
        : { exitCode: 0, stdout: `sftp> ls -lan ${FAKE_FOLDER}/hooks\n-rw-r--r--    ? 1000     1000         4096 Nov 16 14:35 ${FAKE_FOLDER}/hooks\n` }],
      ['is not listed in time', { exitCode: 124 }],
      ['is not reached', NO_CONNECTION],
    ])('is a gap when the folder %s, so no hook is skipped unseen', async (_, answer) => {
      const host = makeHost({ ...IN_A, hooks: ['pre-switch'] });
      host.fail({ step: 'list', name: `${FAKE_FOLDER}/hooks`, answer });
      const reading = await read(host);

      expect(reading.hooks).toEqual([]);
      expect(onlyGap(reading).name).toBe('hooks');
    });
  });

  describe('an unfinished deploy', () => {
    it('names a leftover compose.next.yaml alone when the second slot has no container', async () => {
      const reading = await readHost({ ...IN_A, files: { ...IN_A.files, [NEXT]: composeFile('b') } });
      const { name, detail, fix } = onlyGap(reading);

      expect(reading.slot).toBe('a');
      expect(name).toBe('unfinished-deploy');
      expect(detail).toContain(NEXT);
      expect(fix).toContain(`remove ${FAKE_FOLDER}/${NEXT}`);
      expect(detail + fix).not.toMatch(/orders-[ab]/);
    });

    it.each([
      ['a', 'b', 'running'],
      ['a', 'b', 'created'],
      ['b', 'a', 'running'],
    ] as const)('names the file and the second project, with %s serving and %s %s', async (slot, second, state) => {
      const host = makeHost({
        files: { [CURRENT]: composeFile(slot), [NEXT]: composeFile(second) },
        containers: [...pair(slot), ...pair(second, state)],
      });
      const reading = await read(host);
      const { name, detail, fix } = onlyGap(reading);

      expect([...reading.running].sort()).toEqual(idsOf(host, slot));
      expect(name).toBe('unfinished-deploy');
      expect(detail).toContain(NEXT);
      expect(detail).toContain(`orders-${second}`);
      expect(fix).toContain(`orders-${second}`);
      expect(detail + fix).not.toContain(`orders-${slot}`);
    });

    it('puts compose.previous.yaml back first after a rename that stopped halfway, and stops nothing', async () => {
      const reading = await readHost({
        files: { [PREVIOUS]: composeFile('a'), [NEXT]: composeFile('b') },
        containers: [...pair('a'), ...pair('b')],
      });
      const { name, detail, fix } = onlyGap(reading);

      expect(reading).toMatchObject({ slot: undefined, running: [] });
      expect(name).toBe('unfinished-deploy');
      for (const file of [CURRENT, PREVIOUS, NEXT]) expect(detail).toContain(file);
      expect(fix).toContain(`rename ${FAKE_FOLDER}/${PREVIOUS} to ${CURRENT}`);
      expect(fix).not.toMatch(/remove|stop/);
    });

    it('names the project of a first deploy, and removes nothing that serves', async () => {
      const { name, detail, fix } = onlyGap(await readHost({ files: { [NEXT]: composeFile('a') }, containers: pair('a') }));

      expect(name).toBe('unfinished-deploy');
      expect(detail).toContain('no compose.yaml');
      expect(detail).toContain('orders-a');
      expect(fix).toMatch(/if one of them serves the app, first .* as compose\.yaml/);
    });

    it('names no project to remove while compose.yaml does not say which slot serves', async () => {
      const { gaps } = await readHost({ files: { [CURRENT]: 'services: {}\n', [NEXT]: composeFile('b') }, containers: [...pair('a'), ...pair('b')] });

      expect(gaps.map(({ name }) => name)).toEqual(['unfinished-deploy', 'compose-file']);
      expect(gaps[0]?.fix).toContain('compose.yaml');
      expect(JSON.stringify(gaps[0])).not.toMatch(/orders-[ab]/);
    });
  });

  describe('the compose.yaml', () => {
    it.each([
      ['has no header', 'services: {}\n'],
      ['is empty', ''],
      ['names a slot there is not', composeFile('c')],
      ['has its header on the second line', `\n${composeFile('a')}`],
      ['names another app', composeFile('a', 'orderz')],
    ])('is a gap when it %s, and gives no slot', async (_, text) => {
      const reading = await readHost({ ...IN_A, files: { [CURRENT]: text } });

      expect(reading).toMatchObject({ slot: undefined, running: [] });
      expect(onlyGap(reading)).toMatchObject({ name: 'compose-file', fix: expect.stringContaining(`${FAKE_FOLDER}/${CURRENT}`) });
    });

    it.each([
      ['cannot be read', REFUSED, 'could not be read'],
      ['ends in 255', NO_CONNECTION, onHost
        ? 'could not be read'
        : 'ssh connection'],
      ['does not come in time', { exitCode: 124 }, 'in time'],
    ])('is a gap when it %s', async (_, answer, detail) => {
      const host = makeHost(IN_A);
      host.fail({ step: 'composeFile', answer });
      const reading = await read(host);

      expect(reading.slot).toBeUndefined();
      expect(onlyGap(reading)).toMatchObject({ name: 'compose-file', detail: expect.stringContaining(detail) });
    });
  });

  describe('the containers', () => {
    it.each(['running', 'restarting', 'paused'] as const)('are a gap when %s with no compose.yaml', async (state) => {
      const reading = await readHost({ containers: pair('b', state) });

      expect(reading).toMatchObject({ slot: undefined, running: [] });
      expect(onlyGap(reading)).toMatchObject({ name: 'containers', detail: expect.stringMatching(/orders-b.*no compose\.yaml/) });
    });

    it('are a gap when they run in the slot the file does not name', async () => {
      const host = makeHost({ files: { [CURRENT]: composeFile('b') }, containers: [...pair('a'), ...pair('b')] });
      const reading = await read(host);
      const { name, detail, fix } = onlyGap(reading);

      expect([...reading.running].sort()).toEqual(idsOf(host, 'b'));
      expect(name).toBe('containers');
      expect(detail).toMatch(/orders-a run.* slot b/);
      // Stopping them is safe only once the version the file names serves.
      expect(fix).toMatch(/make sure .*orders-b.* then stop .*orders-a/);
    });

    it.each([
      ['ended with 255', NO_CONNECTION, onHost
        ? 'refused'
        : 'ssh connection'],
      ['late', { exitCode: 124 }, 'in time'],
      ['refused', REFUSED, 'refused'],
      ['unusable', { exitCode: 0, stdout: `${SECRET}|running|orders|serve|a||\n` }, 'label'],
    ])('are a gap when the list is %s, and none counts as running', async (_, answer, detail) => {
      const host = makeHost(IN_A);
      host.fail({ step: 'ps', answer });
      const reading = await read(host);

      expect(reading).toMatchObject({ slot: 'a', running: [] });
      expect(onlyGap(reading)).toMatchObject({ name: 'containers', detail: expect.stringContaining(detail) });
    });
  });

  describe('the files of the host', () => {
    it.each([
      ['.env', 'env-file'],
      ['compose.override.yaml', 'compose-override'],
    ])('are a gap without %s', async (file, name) => {
      const host = makeHost(IN_A);
      host.files.delete(file);

      expect(onlyGap(await read(host))).toMatchObject({ name, detail: expect.stringContaining(file), fix: expect.stringContaining(`${FAKE_FOLDER}/${file}`) });
    });

    it('are a gap each when the app has no folder, and what runs is still seen', async () => {
      const host = makeHost({ containers: pair('a') });
      host.fail({
        step: 'list',
        answer: onHost
          ? { exitCode: 2, stderr: `ls: cannot access '${FAKE_FOLDER}/': No such file or directory\n` }
          : { exitCode: 1, stderr: `Can't ls: "${FAKE_FOLDER}" not found\n` },
      });

      expect((await read(host)).gaps.map(({ name }) => name)).toEqual(['app-folder', 'env-file', 'compose-override', 'containers']);
    });

    it('are unknown when the folder cannot be listed', async () => {
      const host = makeHost({ ...IN_A, hooks: ['start'] });
      host.fail({ step: 'list', answer: REFUSED });
      const reading = await read(host);

      expect(reading).toMatchObject({ slot: undefined, running: [], hooks: [] });
      expect(onlyGap(reading).name).toBe('app-folder');
    });
  });

  describe('readFolder as a whole', () => {
    it('gives every reason at once', async () => {
      const host = makeHost({
        files: { [CURRENT]: 'services: {}\n', [NEXT]: composeFile('b') },
        hooks: ['start'],
      });
      host.files.delete('.env');
      host.files.delete('compose.override.yaml');
      host.fail({ step: 'list', name: `${FAKE_FOLDER}/hooks`, answer: REFUSED });
      host.fail({ step: 'ps', answer: REFUSED });

      expect((await read(host)).gaps.map(({ name }) => name))
        .toEqual(['env-file', 'compose-override', 'hooks', 'unfinished-deploy', 'compose-file', 'containers']);
    });

    it.skipIf(onHost)('says that the host cannot be reached, and asks it nothing more', async () => {
      const host = makeHost({ ...IN_A, hooks: ['start'] });
      host.fail({ step: 'list', answer: NO_CONNECTION });
      host.fail({ step: 'ps', answer: { exitCode: 1, stderr: `command [ssh] has exited with exit status 255 ${SECRET}\n` } });
      const { gaps, ...rest } = await read(host);

      expect(rest).toEqual({ slot: undefined, running: [], hooks: [], findings: gaps, listing: undefined });
      expect(gaps.map(({ name }) => name)).toEqual(['app-folder', 'containers']);
      for (const { detail, fix } of gaps) {
        expect(detail).toContain('the ssh connection to the host failed');
        expect(fix).toContain(`ssh ${FAKE_SSH_HOST}`);
      }
      expect(host.calls).toHaveLength(2);
    });

    it.each([
      ['the time ran out', { exitCode: 124 }, 'did not answer in time'],
      ['the programs are missing', { exitCode: 127, stderr: 'ls: could not be started (ENOENT)\n' }, 'could not be started on this machine'],
    ])('names what to run on the host when %s, and asks nothing more', async (_case, answer, detail) => {
      const host = makeHost({ ...IN_A, hooks: ['start'] });
      host.fail({ step: 'list', answer });
      host.fail({ step: 'ps', answer });
      const { gaps } = await read(host);

      expect(gaps).toMatchObject([
        { name: 'app-folder', detail: expect.stringContaining(detail) },
        { name: 'containers', detail: expect.stringContaining(detail) },
      ]);
      expect(gaps.map(({ fix }) => /^run "([^"]*)"/.exec(fix ?? '')?.[1])).toEqual(onHost
        ? [`ls -lan ${FAKE_FOLDER}/`, 'docker ps']
        : [`ssh ${FAKE_SSH_HOST}`, `ssh ${FAKE_SSH_HOST}`]);
      expect(host.calls).toHaveLength(2);
    });

    it('names what to run on the host for the hooks and the compose.yaml', async () => {
      const host = makeHost({ ...IN_A, hooks: ['start'] });
      host.fail({ step: 'list', name: `${FAKE_FOLDER}/hooks`, answer: { exitCode: 124 } });
      host.fail({ step: 'composeFile', answer: { exitCode: 124 } });

      expect((await read(host)).gaps.map(({ fix }) => /^run "([^"]*)"/.exec(fix ?? '')?.[1])).toEqual(onHost
        ? [`ls -lan ${FAKE_FOLDER}/hooks/`, `cat ${FAKE_FOLDER}/${CURRENT}`]
        : [`ssh ${FAKE_SSH_HOST}`, `ssh ${FAKE_SSH_HOST}`]);
    });

    it('sends the reader to Docker on the host when Docker refuses', async () => {
      const host = makeHost(IN_A);
      host.fail({ step: 'ps', answer: REFUSED });

      expect(onlyGap(await read(host)).fix).toContain(onHost
        ? 'until "docker ps" prints a list'
        : `until "ssh ${FAKE_SSH_HOST} docker ps" prints a list`);
    });

    it.each<[string, FakeHostOptions]>([
      ['a compose.yaml without a header', { files: { [CURRENT]: 'services: {}\n', [NEXT]: composeFile('b') } }],
      ['a rename that stopped halfway', { files: { [PREVIOUS]: composeFile('a'), [NEXT]: composeFile('b') } }],
      ['a first deploy that did not finish', { files: { [NEXT]: composeFile('a') }, containers: pair('a') }],
    ])('says how to go on after %s: there is no check to run on the host itself', async (_case, options) => {
      const { gaps: [first] } = await readHost(options);

      expect(first?.name).toBe('unfinished-deploy');
      expect(first?.fix).toMatch(onHost
        ? /then start the deploy again/
        : /then check again/);
      if (onHost) expect(first?.fix).not.toContain('check again');
    });

    it('asks for hooks and compose.yaml only when they are listed, each once and under a time limit', async () => {
      const bare = makeHost();
      await read(bare);
      const full = makeHost({ ...IN_A, hooks: ['start'] });
      await read(full);

      const [listing] = listFolderCommands(sshHost, FAKE_FOLDER);
      const [hooks] = listHooksCommands(sshHost, FAKE_FOLDER);
      const compose = hostFolderCommand(sshHost, FAKE_FOLDER, 'composeFile', { timeoutMs: QUICK_TIMEOUT_MS });
      expect(bare.calls).toHaveLength(2);
      expect(bare.calls).toContainEqual(listing);
      expect(full.calls).toHaveLength(4);
      expect(full.calls).toContainEqual(listing);
      expect(full.calls).toContainEqual(hooks);
      expect(full.calls).toContainEqual(compose);
      if (!onHost) {
        expect([listing, hooks, compose]).toEqual([
          sftpListCommand(FAKE_SSH_HOST, FAKE_FOLDER),
          sftpListHooksCommand(FAKE_SSH_HOST, FAKE_FOLDER),
          sshFolderCommand(FAKE_SSH_HOST, FAKE_FOLDER, 'composeFile', { timeoutMs: QUICK_TIMEOUT_MS }),
        ]);
      }
      expect(full.calls.every(({ timeoutMs }) => timeoutMs === QUICK_TIMEOUT_MS)).toBe(true);
    });
  });
});
