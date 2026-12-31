import type { FakeHost, FakeHostOptions, Step } from './fake-host.js';
import type { CommandList } from '../src/checks/reply.js';
import type { FolderCommand } from '../src/commands.js';
import type { HostAlias } from '../src/host-commands.js';
import type { Slot } from '../src/host-file.js';
import type { Command } from '../src/runner.js';

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { parseListing } from '../src/checks/app-folder.js';
import { askInOrder } from '../src/checks/reply.js';
import { dockerCommand, sftpListCommand, sshCommand, sshFolderCommand } from '../src/commands.js';
import {
  hostCommand,
  hostDockerCommand,
  hostFolderCommand,
  listFolderCommands,
  listHooksCommands,
  removeNextCommands,
  renameCommands,
  uploadCommands,
  uploadLogCommands,
} from '../src/host-commands.js';
import { fillTemplate } from '../src/host-file.js';
import {
  inspectContainers,
  listContainers,
  readContainerLog,
  removeContainers,
  stopContainers,
} from '../src/switch/containers.js';

import { LS_LINE, MODES, onThisDocker, parseLs } from './fake-host-modes.js';
import { createFakeHost, FAKE_FOLDER, FAKE_SSH_HOST, healthySlots, LOG_SECRET } from './fake-host.js';
import { createFakeRunner } from './fake-runner.js';

const DEPLOY = 'orders-20261116-143552';
const OLD_DEPLOY = 'orders-20261115-090000';
const NEXT = 'compose.next.yaml';
const TEMPLATE = readFileSync(new URL('./fixtures/compose.yaml', import.meta.url), 'utf8');

/** The two containers of a version that runs before a test begins. */
const OLD = [
  { role: 'serve', slot: 'a', deploy: OLD_DEPLOY },
  { role: 'mcp', slot: 'a', deploy: OLD_DEPLOY },
] as const;

let scratch: string;

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), 'service-deploy-'));
});

afterAll(() => rmSync(scratch, { recursive: true }));

/** The text a switch uploads for one slot. */
function composeFor(slot: Slot, suffix = 'k3f9a2'): string {
  const result = fillTemplate(TEMPLATE, { app: 'orders', tag: 'v1.5.0', slot, deploy: DEPLOY, suffix, repo: 'acme/orders-app' });
  if (!result.ok) throw new Error(result.problem.detail);
  return result.text;
}

/** A file of this machine that holds `text`. */
function localFile(text: string, name = 'upload'): string {
  const path = join(mkdtempSync(join(scratch, 'local-')), name);
  writeFileSync(path, text);
  return path;
}

/** The hosts of one mode, and the commands of `src/host-commands.ts` a test sends them. */
function inMode(sshHost: HostAlias) {
  function create(options: FakeHostOptions = {}): FakeHost {
    const host = createFakeHost({ ...options, onHost: sshHost === undefined });
    return sshHost === undefined
      ? { ...host, run: (command, how) => host.run(onThisDocker(command), how) }
      : host;
  }
  const send = async (host: FakeHost, commands: CommandList) => (await askInOrder(host.run, commands)).result;
  const folderCommand = (host: FakeHost, name: FolderCommand) => host.run(hostFolderCommand(sshHost, FAKE_FOLDER, name));
  const upload = (host: FakeHost, text: string, name = NEXT) => send(host, uploadCommands(sshHost, FAKE_FOLDER, localFile(text), name));
  const rename = (host: FakeHost, keepCurrent = true) => send(host, renameCommands(sshHost, FAKE_FOLDER, { keepCurrent }));

  /** A host with the old version in slot a and slot b uploaded and started. */
  async function startedHost(options: FakeHostOptions = {}): Promise<FakeHost> {
    const host = create({ containers: OLD, ...options });
    await upload(host, composeFor('b'));
    await folderCommand(host, 'up');
    return host;
  }

  return { create, send, folderCommand, upload, rename, startedHost };
}

/** The containers of the new slot, as the host holds them. */
function fresh(host: FakeHost) {
  return host.containers().filter(({ slot }) => slot === 'b');
}

function one(host: FakeHost, role: string) {
  const found = fresh(host).find((each) => each.role === role);
  if (!found) throw new Error(`no new ${role} container`);
  return found;
}

function ids(containers: readonly { readonly id: string }[]): string[] {
  return containers.map(({ id }) => id);
}

describe.each(MODES)('the app\'s folder, %s', (_mode, sshHost) => {
  const { create, send, folderCommand, rename } = inMode(sshHost);

  const HEADER = '# service-deploy app=orders tag=v1.4.0 slot=a deploy=orders-20261115-090000\n';

  it.each([
    ['composeFile', 'compose.yaml'],
    ['previousComposeFile', 'compose.previous.yaml'],
  ] as const)('answers %s with the text of %s, and fails without the file', async (name, file) => {
    const host = create();
    const missing = await folderCommand(host, name);
    host.files.set(file, HEADER);

    expect(await folderCommand(host, name)).toEqual({ exitCode: 0, stdout: HEADER, stderr: '' });
    expect(missing).toEqual({ exitCode: 1, stdout: '', stderr: `cat: ${file}: No such file or directory\n` });
  });

  async function listed(host: FakeHost, commands: CommandList, folder: string) {
    const { exitCode, stdout } = await send(host, commands);
    expect(exitCode).toBe(0);
    return sshHost === undefined
      ? parseLs(stdout)
      : parseListing(stdout, folder);
  }

  const listFolder = (host: FakeHost) => listed(host, listFolderCommands(sshHost, FAKE_FOLDER), FAKE_FOLDER);

  it('lists its files, dot files included, and a data folder that uid 1000 owns', async () => {
    const host = create({ files: { 'compose.yaml': HEADER } });
    const listing = await listFolder(host);

    // `ls` sorts the names; the sftp of this host does not.
    expect([...listing.keys()]).toEqual(sshHost === undefined
      ? ['.', '..', '.env', 'compose.override.yaml', 'compose.yaml', 'data']
      : ['.', '..', 'data', '.env', 'compose.override.yaml', 'compose.yaml']);
    expect(listing.get('data')).toEqual({ mode: 'drwxr-xr-x', owner: '1000' });
    expect(listing.get('compose.yaml')?.mode).toMatch(/^-/);
  });

  it('lists the hooks, and has no folder for them unless it is given one', async () => {
    const hooks = `${FAKE_FOLDER}/hooks`;
    const host = create({ hooks: ['pre-switch', 'start'] });

    expect((await listFolder(host)).get('hooks')?.mode).toMatch(/^d/);
    expect([...(await listed(host, listHooksCommands(sshHost, FAKE_FOLDER), hooks)).keys()])
      .toEqual(['.', '..', 'pre-switch', 'start']);

    const bare = create();
    expect((await listFolder(bare)).has('hooks')).toBe(false);
    expect(await send(bare, listHooksCommands(sshHost, FAKE_FOLDER))).toMatchObject(sshHost === undefined
      ? { exitCode: 2, stderr: `ls: cannot access '${hooks}/': No such file or directory\n` }
      : { exitCode: 1, stderr: `Can't ls: "${hooks}" not found\n` });
  });

  it('takes an upload from the local file, whatever its path holds', async () => {
    const host = create();
    const path = localFile('name: orders-b\n', 'a "quoted" \\ name.yaml');

    expect((await send(host, uploadCommands(sshHost, FAKE_FOLDER, path, NEXT))).exitCode).toBe(0);
    expect(host.files.get(NEXT)).toBe('name: orders-b\n');
    expect((await listFolder(host)).has(NEXT)).toBe(true);
  });

  it('puts a log in deploy-logs, which the listing then holds', async () => {
    const host = create();
    expect((await listFolder(host)).has('deploy-logs')).toBe(false);

    const commands = uploadLogCommands(sshHost, FAKE_FOLDER, localFile('a line\n'), `${DEPLOY}.json`);
    expect((await send(host, commands)).exitCode).toBe(0);

    expect(host.files.get(`deploy-logs/${DEPLOY}.json`)).toBe('a line\n');
    const listing = await listFolder(host);
    expect(listing.get('deploy-logs')?.mode).toMatch(/^d/);
    expect([...listing.keys()].filter((name) => name.includes('/'))).toEqual([]);
  });

  it('fails an upload whose local file is not there', async () => {
    const host = create();
    const gone = join(scratch, 'no-such-file');

    expect((await send(host, uploadCommands(sshHost, FAKE_FOLDER, gone, NEXT))).exitCode).toBe(1);
    expect(host.files.has(NEXT)).toBe(false);
  });

  it('renames over the files that are there', async () => {
    const host = create({ files: { 'compose.yaml': 'old', 'compose.previous.yaml': 'older', [NEXT]: 'new' } });

    expect((await rename(host)).exitCode).toBe(0);
    expect(host.files.get('compose.yaml')).toBe('new');
    expect(host.files.get('compose.previous.yaml')).toBe('old');
    expect(host.files.has(NEXT)).toBe(false);
  });

  it('stops a batch at the rename that fails', async () => {
    const host = create({ files: { [NEXT]: 'new' } });

    expect((await rename(host)).exitCode).toBe(1);
    expect(host.files.has('compose.yaml')).toBe(false);
    expect(host.files.get(NEXT)).toBe('new');

    expect((await rename(host, false)).exitCode).toBe(0);
    expect(host.files.get('compose.yaml')).toBe('new');
  });

  it('removes compose.next.yaml, and fails when there is none', async () => {
    const host = create({ files: { [NEXT]: 'new' } });
    const remove = () => send(host, removeNextCommands(sshHost, FAKE_FOLDER));

    expect((await remove()).exitCode).toBe(0);
    expect(host.files.has(NEXT)).toBe(false);
    expect((await remove()).exitCode).toBe(1);
  });

  it('runs the pre-switch hook it has, and no other', async () => {
    expect((await folderCommand(create({ hooks: ['pre-switch'] }), 'preSwitchHook')).exitCode).toBe(0);
    expect((await folderCommand(create({ hooks: ['start'] }), 'preSwitchHook')).exitCode).toBe(127);
  });

  it.each([NEXT, 'compose.override.yaml'])('pulls and starts nothing without %s', async (file) => {
    const host = create({ files: { [NEXT]: composeFor('b') } });
    host.files.delete(file);

    expect((await folderCommand(host, 'pull')).exitCode).toBe(1);
    expect((await folderCommand(host, 'up')).exitCode).toBe(1);
    expect(host.containers()).toEqual([]);
  });
});

describe.each(MODES)('starting a slot, %s', (_mode, sshHost) => {
  const { create, folderCommand, upload, startedHost } = inMode(sshHost);

  it('leaves everything as it is on a pull', async () => {
    const host = create({ containers: OLD, files: { [NEXT]: composeFor('b') } });
    const before = host.containers();

    expect((await folderCommand(host, 'pull')).exitCode).toBe(0);
    expect(host.containers()).toEqual(before);
  });

  it.each(['up', 'startHook'] as const)('starts the containers compose.next.yaml names, on %s', async (command) => {
    const host = create({ containers: OLD, hooks: ['start'] });
    await upload(host, composeFor('b'));

    expect((await folderCommand(host, command)).exitCode).toBe(0);

    const answer = await listContainers(host.run, FAKE_SSH_HOST, { deploy: DEPLOY });
    expect(answer).toMatchObject({ ok: true });
    expect(answer.ok && answer.value).toEqual(expect.arrayContaining([
      { id: one(host, 'serve').id, state: 'running', app: 'orders', role: 'serve', slot: 'b', instance: 'orders-serve-k3f9a2', deploy: DEPLOY },
      { id: one(host, 'mcp').id, state: 'running', app: 'orders', role: 'mcp', slot: 'b', instance: 'orders-mcp-k3f9a2', deploy: DEPLOY },
    ]));
    expect(answer.ok && answer.value).toHaveLength(2);
    expect(new Set(ids(host.containers())).size).toBe(4);
  });

  it('runs no start hook that the folder does not have', async () => {
    const host = create({ files: { [NEXT]: composeFor('b') } });

    expect((await folderCommand(host, 'startHook')).exitCode).toBe(127);
    expect(host.containers()).toEqual([]);
  });

  it('reads APP_ID from the host\'s .env, as Compose does', async () => {
    const host = await startedHost({ files: { '.env': 'APP_ID=other\n' } });

    expect(fresh(host).map(({ app }) => app)).toEqual(['other', 'other']);
    expect(await listContainers(host.run, FAKE_SSH_HOST, { app: 'other' })).toMatchObject({ ok: true, value: [{}, {}] });
  });

  it('keeps what runs, starts what is stopped and creates only what is missing when it runs again', async () => {
    const host = await startedHost();
    const [serve, mcp] = [one(host, 'serve').id, one(host, 'mcp').id];

    await removeContainers(host.run, FAKE_SSH_HOST, [serve]);
    await stopContainers(host.run, FAKE_SSH_HOST, [mcp]);
    await folderCommand(host, 'up');

    expect(fresh(host)).toHaveLength(2);
    expect(one(host, 'mcp')).toMatchObject({ id: mcp, state: 'running' });
    expect(one(host, 'serve').id).not.toBe(serve);
  });
});

describe.each(MODES)('starting a slot whose override scales a service, %s', (_mode, sshHost) => {
  const { folderCommand, startedHost } = inMode(sshHost);

  const SCALED = 'services:\n  serve:\n    scale: 2\n';

  it('starts as many containers as the scale, under one instance name, and keeps them when it runs again', async () => {
    const host = await startedHost({ files: { 'compose.override.yaml': SCALED } });
    const before = ids(fresh(host));

    expect(fresh(host).map(({ role, instance }) => [role, instance])).toEqual([
      ['serve', 'orders-serve-k3f9a2'],
      ['serve', 'orders-serve-k3f9a2'],
      ['mcp', 'orders-mcp-k3f9a2'],
    ]);

    await folderCommand(host, 'up');
    expect(ids(fresh(host))).toEqual(before);
  });

  it('makes only the one that is missing', async () => {
    const host = await startedHost({ files: { 'compose.override.yaml': SCALED } });
    const [first, second] = fresh(host).filter(({ role }) => role === 'serve');

    await removeContainers(host.run, FAKE_SSH_HOST, [first?.id ?? '']);
    await folderCommand(host, 'up');

    const serves = ids(fresh(host).filter(({ role }) => role === 'serve'));
    expect(serves).toHaveLength(2);
    expect(serves).toContain(second?.id);
    expect(serves).not.toContain(first?.id);
  });
});

describe.each(MODES)('starting a slot that ran an earlier version, %s', (_mode, sshHost) => {
  const { create, folderCommand } = inMode(sshHost);

  it('puts new containers in the place of those the file no longer describes, as Compose does', async () => {
    const host = create({ containers: OLD, files: { [NEXT]: composeFor('a') } });
    const old = host.containers();
    await folderCommand(host, 'up');

    const now = host.containers();
    expect(now.map(({ role, deploy, state }) => [role, deploy, state])).toEqual([['serve', DEPLOY, 'running'], ['mcp', DEPLOY, 'running']]);
    expect(now.filter(({ id }) => old.some((each) => each.id === id))).toEqual([]);
  });
});

describe.each(MODES)('how a new container behaves over time, %s', (_mode, sshHost) => {
  const { create, folderCommand, startedHost } = inMode(sshHost);

  async function inspected(host: FakeHost, role: string) {
    const answer = await inspectContainers(host.run, FAKE_SSH_HOST, [one(host, role).id]);
    if (!answer.ok) throw new Error(answer.reason);
    return answer.value[0];
  }

  it('is healthy after 5 seconds unless a test says otherwise', async () => {
    const host = await startedHost();

    await host.wait(4999);
    expect(await inspected(host, 'serve')).toMatchObject({ state: 'running', health: 'starting', restarts: 0 });
    await host.wait(1);
    expect(await inspected(host, 'serve')).toMatchObject({ state: 'running', health: 'healthy', restarts: 0 });
    expect(host.now()).toBe(5000);
  });

  it.each<[string, Parameters<FakeHost['behave']>[1], object]>([
    ['healthy after n seconds', { healthyAfter: 30 }, { health: 'healthy', restarts: 0 }],
    ['unhealthy after n seconds', { unhealthyAfter: 30 }, { health: 'unhealthy', restarts: 0 }],
    ['starting for good', { staysStarting: true }, { health: 'starting', restarts: 0 }],
    ['exiting again and again', { exitsEvery: 10 }, { health: 'starting', restarts: 3 }],
  ])('can be %s', async (_case, behaviour, after) => {
    const host = create();
    host.behave('serve', behaviour);
    host.files.set(NEXT, composeFor('b'));
    await folderCommand(host, 'up');

    await host.wait(29_000);
    expect(await inspected(host, 'serve')).toMatchObject({ state: 'running', health: 'starting' });
    await host.wait(1000);
    expect(await inspected(host, 'serve')).toMatchObject({ state: 'running', ...after });
    // The other role keeps the default.
    expect(await inspected(host, 'mcp')).toMatchObject({ health: 'healthy' });
  });

  it('takes the behaviours of a role one container at a time, and keeps the last', async () => {
    const host = create();
    host.behave('serve', { staysStarting: true }, { healthyAfter: 0 });
    host.files.set(NEXT, composeFor('b'));
    const health: string[] = [];

    for (let round = 0; round < 3; round += 1) {
      await folderCommand(host, 'up');
      health.push(one(host, 'serve').health);
      await removeContainers(host.run, FAKE_SSH_HOST, [one(host, 'serve').id]);
    }

    expect(health).toEqual(['starting', 'healthy', 'healthy']);
  });

  it('stands still once the container is stopped', async () => {
    const host = create();
    host.behave('serve', { exitsEvery: 10 });
    host.files.set(NEXT, composeFor('b'));
    await folderCommand(host, 'up');

    await host.wait(10_000);
    await stopContainers(host.run, FAKE_SSH_HOST, [one(host, 'serve').id]);
    await host.wait(60_000);

    expect(one(host, 'serve')).toMatchObject({ state: 'exited', restarts: 1 });
  });
});

describe.each(MODES)('up, where Compose waits for serve, %s', (_mode, sshHost) => {
  const { create, folderCommand, startedHost } = inMode(sshHost);

  it.each(['up', 'startHook'] as const)('fails %s when serve does not get healthy, and leaves mcp created', async (command) => {
    const host = create({ upNeedsHealthyServe: true, hooks: ['start'], files: { [NEXT]: composeFor('b') } });
    host.behave('serve', { unhealthyAfter: 0 });

    const result = await folderCommand(host, command);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('dependency failed to start: container orders-b-serve-1');
    expect(one(host, 'serve')).toMatchObject({ state: 'running' });
    expect(one(host, 'mcp')).toMatchObject({ state: 'created', health: 'none', restarts: 0 });
  });

  it('starts the mcp it left once a serve that gets healthy takes the place of the other', async () => {
    const host = create({ upNeedsHealthyServe: true, files: { [NEXT]: composeFor('b') } });
    host.behave('serve', { exitsEvery: 1 }, { healthyAfter: 5 });
    await folderCommand(host, 'up');
    const mcp = one(host, 'mcp').id;

    await removeContainers(host.run, FAKE_SSH_HOST, [one(host, 'serve').id]);

    expect((await folderCommand(host, 'up')).exitCode).toBe(0);
    expect(one(host, 'mcp')).toMatchObject({ id: mcp, state: 'running' });
  });

  it('starts both when serve gets healthy', async () => {
    const host = await startedHost({ upNeedsHealthyServe: true });

    expect(fresh(host).map(({ state }) => state)).toEqual(['running', 'running']);
  });
});

describe.each(MODES)('the containers of the host, %s', (_mode, sshHost) => {
  const { create, folderCommand, startedHost } = inMode(sshHost);

  it('starts with those it is given, healthy and running unless said otherwise', async () => {
    const host = create({
      containers: [
        { role: 'serve', slot: 'a' },
        { role: 'mcp', slot: 'a', state: 'exited', health: 'unhealthy', restarts: 2 },
      ],
    });
    await host.wait(3_600_000);

    expect(host.containers()).toMatchObject([
      { app: 'orders', role: 'serve', slot: 'a', state: 'running', health: 'healthy', restarts: 0 },
      { app: 'orders', role: 'mcp', slot: 'a', state: 'exited', health: 'unhealthy', restarts: 2 },
    ]);
    const answer = await listContainers(host.run, FAKE_SSH_HOST, { app: 'orders' });
    expect(answer).toMatchObject({ ok: true, value: [{}, {}] });
  });

  it('are listed by their label alone', async () => {
    const host = await startedHost();
    const owned = async (owner: Parameters<typeof listContainers>[2]) => {
      const answer = await listContainers(host.run, FAKE_SSH_HOST, owner);
      return answer.ok
        ? ids(answer.value).sort()
        : [];
    };

    expect(await owned({ app: 'orders' })).toEqual(ids(host.containers()).sort());
    expect(await owned({ deploy: DEPLOY })).toEqual(ids(fresh(host)).sort());
    expect(await owned({ app: 'billing' })).toEqual([]);
  });

  it('cannot be inspected once one of them is gone', async () => {
    const host = await startedHost();
    const [serve, mcp] = [one(host, 'serve').id, one(host, 'mcp').id];
    await removeContainers(host.run, FAKE_SSH_HOST, [serve]);

    expect(await inspectContainers(host.run, FAKE_SSH_HOST, [serve, mcp])).toMatchObject({ ok: false, kind: 'failed' });
    expect(await inspectContainers(host.run, FAKE_SSH_HOST, [mcp])).toMatchObject({ ok: true });
  });

  it('are removed, those that are gone included, and stopped, which tells of a gone one', async () => {
    const host = await startedHost();
    const [serve, mcp] = [one(host, 'serve').id, one(host, 'mcp').id];

    expect(await removeContainers(host.run, FAKE_SSH_HOST, [serve])).toMatchObject({ ok: true });
    expect(await removeContainers(host.run, FAKE_SSH_HOST, [serve])).toMatchObject({ ok: true });
    expect(await stopContainers(host.run, FAKE_SSH_HOST, [serve, mcp])).toMatchObject({ ok: false, kind: 'failed' });

    expect(fresh(host)).toMatchObject([{ id: mcp, state: 'exited' }]);
  });

  it('print a log on both outputs, with a secret a finding must not hold', async () => {
    const host = create({ files: { [NEXT]: composeFor('b') } });
    host.behave('serve', { exitsEvery: 10 });
    await folderCommand(host, 'up');
    await host.wait(25_000);

    const answer = await readContainerLog(host.run, FAKE_SSH_HOST, one(host, 'serve').id);

    expect(answer.ok && answer.value).toBe([
      `2026-11-16T14:35:00.000000000Z orders-serve-k3f9a2 starts with password ${LOG_SECRET}\n`,
      '2026-11-16T14:35:10.000000000Z orders-serve-k3f9a2 exited with 1\n',
      '2026-11-16T14:35:20.000000000Z orders-serve-k3f9a2 exited with 1\n',
    ].join(''));
  });

  it('have no log once they are gone', async () => {
    const host = await startedHost();
    const { id } = one(host, 'serve');
    await removeContainers(host.run, FAKE_SSH_HOST, [id]);

    expect(await readContainerLog(host.run, FAKE_SSH_HOST, id)).toMatchObject({ ok: false, kind: 'failed' });
  });
});

describe.each(MODES)('a step that a test makes fail, %s', (_mode, sshHost) => {
  const { create, send, folderCommand, upload, rename } = inMode(sshHost);

  /** A host on which each step would go through. */
  async function readyHost(): Promise<FakeHost> {
    const host = create({ containers: OLD, hooks: ['pre-switch', 'start'], files: { 'compose.yaml': 'old' } });
    await upload(host, composeFor('b'));
    return host;
  }

  const old = (host: FakeHost) => ids(host.containers());
  const STEPS: readonly (readonly [Step, (host: FakeHost) => Command])[] = [
    ...(['composeFile', 'preSwitchHook', 'pull', 'up', 'startHook'] as const).map((name) => [
      name,
      () => hostFolderCommand(sshHost, FAKE_FOLDER, name),
    ] as const),
    ['list', () => listFolderCommands(sshHost, FAKE_FOLDER)[0]],
    ['upload', () => uploadCommands(sshHost, FAKE_FOLDER, localFile('other'), NEXT)[0]],
    ['rename', () => renameCommands(sshHost, FAKE_FOLDER, { keepCurrent: true })[0]],
    ['remove', () => removeNextCommands(sshHost, FAKE_FOLDER)[0]],
    ['ps', () => hostDockerCommand(sshHost, ['ps', '--all', '--no-trunc', '--filter', 'label=open-tomato.app=orders', '--format', '{{.ID}}'])],
    ['inspect', (host) => hostDockerCommand(sshHost, ['inspect', '--type', 'container', '--format', '{{.ID}}', ...old(host)])],
    ['logs', (host) => hostDockerCommand(sshHost, ['logs', '--timestamps', old(host)[0]!])],
    ['rm', (host) => hostDockerCommand(sshHost, ['rm', '--force', ...old(host)])],
    ['stop', (host) => hostDockerCommand(sshHost, ['stop', ...old(host)])],
  ];

  it.each(STEPS)('%s ends with 1 and changes nothing', async (step, command) => {
    const host = await readyHost();
    const [files, containers] = [[...host.files], host.containers()];
    host.fail({ step });

    expect((await host.run(command(host))).exitCode).toBe(1);
    expect([...host.files]).toEqual(files);
    expect(host.containers()).toEqual(containers);
  });

  it.skipIf(sshHost === undefined)('answers with what the test gives, such as a lost connection', async () => {
    const host = create();
    host.fail({ step: 'ps', answer: { exitCode: 255, stderr: 'ssh: connect to host failed\n' } });

    expect(await listContainers(host.run, FAKE_SSH_HOST, { app: 'orders' })).toMatchObject({ ok: false, kind: 'unreachable' });
  });

  it('fails only as often as asked', async () => {
    const host = create();
    host.fail({ step: 'pull', times: 2 });
    host.files.set(NEXT, composeFor('b'));

    const codes: number[] = [];
    for (let at = 0; at < 3; at += 1) codes.push((await folderCommand(host, 'pull')).exitCode);

    expect(codes).toEqual([1, 1, 0]);
  });

  it('can fail at one name alone, which leaves a rename halfway', async () => {
    const host = create({ files: { 'compose.yaml': 'old', [NEXT]: 'new' } });
    host.fail({ step: 'rename', name: NEXT });

    expect((await rename(host)).exitCode).toBe(1);
    expect([...host.files.keys()].sort()).toEqual(['.env', NEXT, 'compose.override.yaml', 'compose.previous.yaml']);
  });

  it('can fail the upload of a log by its pattern and let the others through', async () => {
    const host = create();
    host.fail({ step: 'upload', name: /^deploy-logs\// });

    expect((await upload(host, 'new')).exitCode).toBe(0);
    const log = uploadLogCommands(sshHost, FAKE_FOLDER, localFile('a line\n'), 'x.log');
    expect((await send(host, log)).exitCode).toBe(1);
  });
});

describe.each(MODES)('the running containers at every command, %s', (_mode, sshHost) => {
  const { create, folderCommand, startedHost } = inMode(sshHost);

  it('are recorded as each command leaves them, with the time', async () => {
    const host = create({ containers: OLD, files: { [NEXT]: composeFor('b') } });

    await folderCommand(host, 'pull');
    await host.wait(2000);
    await folderCommand(host, 'up');
    await stopContainers(host.run, FAKE_SSH_HOST, ids(host.containers().filter(({ slot }) => slot === 'a')));

    expect(host.moments.map(({ command }) => command)).toEqual(host.calls);
    expect(host.moments.map(({ at, running }) => [at, running.map(({ slot }) => slot).join('')]))
      .toEqual([[0, 'aa'], [2000, 'aabb'], [2000, 'bb']]);
  });

  it('show whether a whole healthy slot ran', async () => {
    const host = await startedHost();
    await stopContainers(host.run, FAKE_SSH_HOST, ids(host.containers().filter(({ slot }) => slot === 'a')));

    expect(host.moments.map(({ running }) => healthySlots(running))).toEqual([['a'], ['a'], []]);
    await host.wait(5000);
    expect(healthySlots(host.containers())).toEqual(['b']);
  });

  it('counts a slot only when serve and mcp both run and are healthy', () => {
    const serve = { role: 'serve', slot: 'a', state: 'running', health: 'healthy' } as const;
    const mcp = { ...serve, role: 'mcp' } as const;

    expect(healthySlots([serve, mcp])).toEqual(['a']);
    expect(healthySlots([serve])).toEqual([]);
    expect(healthySlots([serve, { ...mcp, health: 'starting' }])).toEqual([]);
    expect(healthySlots([serve, { ...mcp, state: 'exited' }])).toEqual([]);
    expect(healthySlots([serve, { ...mcp, slot: 'b' }])).toEqual([]);
  });
});

describe('a command the host does not know', () => {
  const onHost = { sshHost: FAKE_SSH_HOST };
  const batch = (...lines: string[]): Command => ({
    ...sftpListCommand(FAKE_SSH_HOST, FAKE_FOLDER),
    stdin: lines.map((line) => `${line}\n`).join(''),
  });
  const ID = '0'.repeat(64);

  it.each<[string, Command]>([
    ['a folder command in another folder', sshFolderCommand(FAKE_SSH_HOST, '/srv/apps/billing', 'up')],
    ['a folder command on another host', sshFolderCommand('other-host', FAKE_FOLDER, 'up')],
    ['a constant of the host itself', sshCommand(FAKE_SSH_HOST, 'composeVersion')],
    ['Compose through Docker', dockerCommand(['compose', 'up', '-d'], onHost)],
    ['docker of this machine', dockerCommand(['ps', '--all', '--no-trunc', '--filter', 'label=a=b', '--format', '{{.ID}}'])],
    ['a stop with a time', dockerCommand(['stop', '--time', '10', ID], onHost)],
    ['a removal by name', dockerCommand(['rm', '--force', 'orders-serve-1'], onHost)],
    ['a format it cannot fill', dockerCommand(['ps', '--all', '--no-trunc', '--filter', 'label=a=b', '--format', '{{.Names}}'], onHost)],
    ['a list without a filter', dockerCommand(['ps', '--all'], onHost)],
    ['a listing of another folder', sftpListCommand(FAKE_SSH_HOST, '/srv/apps/billing')],
    ['a batch in another folder', batch('cd /srv/apps/billing', 'rm compose.next.yaml')],
    ['a batch without its folder', batch('rm compose.next.yaml')],
    ['a batch with a line it cannot read', batch(`cd ${FAKE_FOLDER}`, 'rm compose.next.yaml', 'chmod 777 data')],
    ['a removal outside the folder', batch(`cd ${FAKE_FOLDER}`, 'rm ../billing/compose.yaml')],
  ])('is unscripted: %s', async (_case, command) => {
    const host = createFakeHost({ files: { [NEXT]: 'new' } });

    await expect(host.run(command)).rejects.toThrow(/^unscripted command: /);

    expect(host.unscripted).toEqual([command]);
    expect(host.files.get(NEXT)).toBe('new');
  });

  it('is left to the other entries of a script the host\'s entries are part of', async () => {
    const host = createFakeHost({ containers: OLD });
    const fake = createFakeRunner([{ when: 'docker push' }, ...host.script]);
    const push = dockerCommand(['push', 'registry.example.com/open-tomato/orders:v1.5.0'], onHost);
    const build = dockerCommand(['buildx', 'build'], onHost);

    expect((await fake.run(push)).exitCode).toBe(0);
    expect(await listContainers(fake.run, FAKE_SSH_HOST, { app: 'orders' })).toMatchObject({ ok: true, value: [{}, {}] });
    await expect(fake.run(build)).rejects.toThrow('unscripted');

    expect(fake.unscripted).toEqual([build]);
    expect(host.unscripted).toEqual([]);
    expect(host.moments).toHaveLength(1);
  });
});

/** The commands of the on-host mode, one or more of each kind, as `src/host-commands.ts` builds them. */
function onHostCommands(folder: string): readonly (readonly [string, Command])[] {
  const [makeLogs, copyLog] = uploadLogCommands(undefined, folder, '/tmp/upload', 'x.log');
  return [
    ...(['composeFile', 'up', 'preSwitchHook'] as const).map((name) => [name, hostFolderCommand(undefined, folder, name)] as const),
    ['a listing', listFolderCommands(undefined, folder)[0]],
    ['a listing of the hooks', listHooksCommands(undefined, folder)[0]],
    ['an upload', uploadCommands(undefined, folder, '/tmp/upload', NEXT)[0]],
    ['the folder of the logs', makeLogs],
    ['the upload of a log', copyLog!],
    ['a rename', renameCommands(undefined, folder, { keepCurrent: false })[0]],
    ['a removal', removeNextCommands(undefined, folder)[0]],
  ];
}

const STOP = ['stop', '0'.repeat(64)];
/** A host on which the commands a test sends would find something to do. */
const FULL = { containers: OLD, hooks: ['pre-switch'], files: { 'compose.yaml': 'old', [NEXT]: 'new' } };

async function expectUnscripted(host: FakeHost, command: Command) {
  const files = [...host.files];

  await expect(host.run(command)).rejects.toThrow(/^unscripted command: /);

  expect(host.unscripted).toEqual([command]);
  expect(host.moments).toEqual([]);
  expect([...host.files]).toEqual(files);
}

describe('a command the host does not know without onHost', () => {
  it.each<readonly [string, Command]>([
    ...onHostCommands(FAKE_FOLDER),
    ['docker on the host', hostDockerCommand(undefined, STOP)],
  ])('is unscripted: %s', async (_case, command) => {
    await expectUnscripted(createFakeHost(FULL), command);
  });
});

describe('a command the host does not know on the host itself', () => {
  const inFolder = (name: string) => `${FAKE_FOLDER}/${name}`;
  const change = (program: string, ...args: readonly string[]): Command => ({
    ...removeNextCommands(undefined, FAKE_FOLDER)[0],
    program,
    args,
  });
  const thisDocker = hostDockerCommand(undefined, STOP);

  it.each<readonly [string, Command]>([
    ['a folder command over ssh', sshFolderCommand(FAKE_SSH_HOST, FAKE_FOLDER, 'up')],
    ['a constant over ssh', sshCommand(FAKE_SSH_HOST, 'composeVersion')],
    ['a listing over sftp', sftpListCommand(FAKE_SSH_HOST, FAKE_FOLDER)],
    ['a removal over sftp', removeNextCommands(FAKE_SSH_HOST, FAKE_FOLDER)[0]],
    ['docker over ssh', dockerCommand(STOP, { sshHost: FAKE_SSH_HOST })],
    ['docker with another DOCKER_HOST', { ...thisDocker, env: { ...thisDocker.env, DOCKER_HOST: 'unix:///run/other.sock' } }],
    ['docker that keeps the environment\'s DOCKER_HOST', dockerCommand(STOP)],
    ['Compose through docker', hostDockerCommand(undefined, ['compose', 'up', '-d'])],
    ['a constant of the host itself', hostCommand(undefined, 'daemonConfig')],
    ...onHostCommands('/srv/apps/events'), // As long as the app's folder: only the path tells them apart.
    ['a folder command without a cwd', { ...hostFolderCommand(undefined, FAKE_FOLDER, 'up'), cwd: undefined }],
    ['a removal that climbs out', change('rm', '--', inFolder('../billing/compose.yaml'))],
    ['a removal in a folder that starts alike', change('rm', '--', `${FAKE_FOLDER}-old/${NEXT}`)],
    ['a removal of the folder', change('rm', '--', FAKE_FOLDER)],
    ['a removal with another option', change('rm', '-rf', '--', inFolder(NEXT))],
    ['a removal of two files', change('rm', '--', inFolder(NEXT), inFolder('compose.yaml'))],
    ['a rename out of the folder', change('mv', '-f', '-T', '--', inFolder(NEXT), '/tmp/compose.yaml')],
    ['a rename into the folder', change('mv', '-f', '-T', '--', '/tmp/compose.yaml', inFolder(NEXT))],
    ['a copy without -T', change('cp', '--', '/tmp/x', inFolder(NEXT))],
    ['another folder made in the folder', change('mkdir', '-p', '--', inFolder('other'))],
  ])('is unscripted: %s', async (_case, command) => {
    await expectUnscripted(createFakeHost({ ...FULL, onHost: true }), command);
  });
});

describe('the listing on the host itself', () => {
  const { create, send } = inMode(undefined);
  const list = (host: FakeHost) => send(host, listFolderCommands(undefined, FAKE_FOLDER));
  const hooks = `${FAKE_FOLDER}/hooks`;

  it('is a total line, then one line for each bare name, as ls prints it', async () => {
    const host = create({ hooks: ['start'], files: { 'deploy-logs/x.log': 'a line\n' } });

    const { stdout } = await list(host);
    const [total, ...lines] = stdout.split('\n').slice(0, -1);

    expect(total).toMatch(/^total \d+$/);
    expect(lines.filter((line) => !LS_LINE.test(line))).toEqual([]);
    expect([...parseLs(stdout).keys()]).toEqual(['.', '..', '.env', 'compose.override.yaml', 'data', 'deploy-logs', 'hooks']);
    expect(stdout).not.toContain('/');
    expect(stdout.endsWith('\n')).toBe(true);
  });

  it('can be made to fail for the hooks alone, by the folder\'s path', async () => {
    const host = create({ hooks: ['start'] });
    host.fail({ step: 'list', name: hooks });

    expect((await list(host)).exitCode).toBe(0);
    expect((await send(host, listHooksCommands(undefined, FAKE_FOLDER))).exitCode).toBe(1);
  });

  it('holds deploy-logs once mkdir made it, and no log goes in before that', async () => {
    const host = create();
    const [makeLogs, copyLog] = uploadLogCommands(undefined, FAKE_FOLDER, localFile('a line\n'), 'x.log');
    const names = async () => [...parseLs((await list(host)).stdout).keys()];

    expect((await host.run(copyLog!)).exitCode).toBe(1);
    expect(host.files.has('deploy-logs/x.log')).toBe(false);
    expect((await host.run(makeLogs)).exitCode).toBe(0);
    expect(await names()).toContain('deploy-logs');
    expect((await host.run(makeLogs)).exitCode).toBe(0);
  });
});

describe('a hook the host itself does not have', () => {
  it.each([
    ['preSwitchHook', './hooks/pre-switch: could not be started (ENOENT)\n'],
    ['startHook', 'env: \'./hooks/start\': No such file or directory\n'],
  ] as const)('ends %s with 127, as on a real host', async (name, stderr) => {
    expect(await inMode(undefined).folderCommand(createFakeHost({ onHost: true }), name)).toEqual({ exitCode: 127, stdout: '', stderr });
  });
});
