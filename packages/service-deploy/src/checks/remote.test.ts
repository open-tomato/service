import type { Command, CommandResult } from '../runner.js';

import { describe, expect, it } from 'vitest';

import { MODES } from '../../tests/fake-host-modes.js';
import { createFakeRunner } from '../../tests/fake-runner.js';
import { QUICK_TIMEOUT_MS, REMOTE_COMMANDS } from '../commands.js';

import { checkRemote } from './remote.js';

const FOLDER = '/srv/apps/orders';
const SECRET = 'fake-token-abcd';

type Answer = Partial<CommandResult>;

/** What the fake host answers; a key left out keeps the answer of a host with no gap. */
interface Host {
  readonly docker?: Answer;
  readonly network?: Answer;
  readonly compose?: Answer;
  readonly account?: Answer;
  readonly daemon?: Answer;
  readonly listing?: Answer;
  /** The app's containers. */
  readonly containers?: Answer;
  /** What `hooks` lists, when the folder holds it. */
  readonly hooks?: Answer;
  /** What `compose.yaml` holds, when the folder has it. */
  readonly composeFile?: Answer;
}

describe.each(MODES)('the checks %s', (_mode, sshHost) => {
  const INPUT = { appId: 'orders', sshHost, root: '/srv/apps', proxyNetwork: 'proxy' } as const;
  const onHost = sshHost === undefined;

  function line(mode: string, name: string, owner = 'deploy'): string {
    return onHost
      ? `${mode} 1 ${owner.padEnd(6)} ${owner.padEnd(6)} 4096 Dec 28 03:25 ${name}`
      : `${mode}    ? ${owner.padEnd(8)} ${owner.padEnd(8)}     4096 Dec 28 03:25 ${FOLDER}/${name}`;
  }

  /**
   * What the app's folder prints. sftp opens with its echo of the batch line, and
   * ls with a total. The owner of an ls is a number on a real host, and a name in
   * these cases too, which reads the same.
   */
  function listed(...entries: readonly string[]): Answer {
    if (onHost) return { stdout: ['total 24', line('drwxr-xr-x', '.'), line('drwxr-xr-x', '..', 'root'), ...entries, ''].join('\n') };
    return {
      stdout: [`sftp> ls -lan ${FOLDER}`, line('drwxr-xr-x', '.'), line('drwxr-xr-x', '..', 'root'), ...entries, ''].join('\n'),
    };
  }

  const ENV = line('-rw-------', '.env');
  const OVERRIDE = line('-rw-r--r--', 'compose.override.yaml');
  const DATA = line('drwxr-xr-x', 'data');
  const COMPOSE = line('-rw-r--r--', 'compose.yaml');
  const NEXT = line('-rw-r--r--', 'compose.next.yaml');
  const HOOKS = line('drwxr-xr-x', 'hooks');

  /** What Docker prints for a container of the app in a slot. */
  function container(slot: 'a' | 'b', state = 'running'): string {
    return `${(slot === 'a'
      ? '1'
      : '2').repeat(64)}|${state}|orders|serve|${slot}|orders-serve-abc123|orders-20261115-090000\n`;
  }

  /** A host that runs slot a and has nothing left over. */
  const IN_A = {
    listing: listed(ENV, OVERRIDE, DATA, COMPOSE, HOOKS),
    composeFile: { stdout: '# service-deploy app=orders tag=v1.3.0 slot=a deploy=orders-20261115-090000\nname: orders-a\n' },
    containers: { stdout: container('a') },
  } as const satisfies Host;

  const GC = { builder: { gc: { enabled: true, defaultKeepStorage: '20GB' } } };
  const NO_CONNECTION: Answer = { exitCode: 255, stderr: 'ssh: connect to host 192.0.2.10 port 22: No route to host\n' };
  const NO_DOCKER_CONNECTION: Answer = {
    exitCode: 1,
    stdout: '\n',
    stderr: 'error during connect: Get "http://docker.example.com/v1.52/version": command [ssh -o ConnectTimeout=30 -T -- deploy-host docker system dial-stdio] has exited with exit status 255, make sure the URL is valid\n',
  };
  const UNREACHABLE: Host = {
    docker: NO_DOCKER_CONNECTION,
    network: NO_DOCKER_CONNECTION,
    compose: NO_CONNECTION,
    account: NO_CONNECTION,
    daemon: NO_CONNECTION,
    listing: NO_CONNECTION,
    containers: NO_DOCKER_CONNECTION,
  };

  /** On the host the same programs run, with no ssh before them. */
  function fakeThisHost(host: Host) {
    return createFakeRunner([
      { when: 'docker version', answer: host.docker ?? { stdout: '29.1.3\n' } },
      { when: 'docker network inspect', answer: host.network ?? { stdout: 'proxy\n' } },
      { when: 'docker compose version', answer: host.compose ?? { stdout: 'Docker Compose version v2.40.3\n' } },
      { when: 'getent passwd 1000', answer: host.account ?? { stdout: 'deploy:x:1000:1000:Deploy:/srv/deploy:/bin/sh\n' } },
      { when: 'cat /etc/docker/daemon.json', answer: host.daemon ?? { stdout: JSON.stringify(GC) } },
      { when: `ls -lan ${FOLDER}/hooks/`, answer: host.hooks ?? { stdout: `total 0\n${line('drwxr-xr-x', '.')}\n` } },
      { when: `ls -lan ${FOLDER}/`, answer: host.listing ?? listed(ENV, OVERRIDE, DATA) },
      { when: 'docker ps', answer: host.containers ?? {} },
      { when: 'cat compose.yaml', answer: host.composeFile ?? {} },
    ]);
  }

  function fakeHost(host: Host = {}) {
    if (onHost) return fakeThisHost(host);
    return createFakeRunner([
      { when: 'docker version', answer: host.docker ?? { stdout: '29.1.3\n' } },
      { when: 'docker network inspect', answer: host.network ?? { stdout: 'proxy\n' } },
      { when: /^ssh .* docker compose version$/, answer: host.compose ?? { stdout: 'Docker Compose version v2.40.3\n' } },
      { when: /^ssh .* getent passwd 1000$/, answer: host.account ?? { stdout: 'deploy:x:1000:1000:Deploy:/srv/deploy:/bin/sh\n' } },
      { when: /^ssh .* cat \/etc\/docker\/daemon\.json$/, answer: host.daemon ?? { stdout: JSON.stringify(GC) } },
      {
        when: 'sftp',
        answer: ({ stdin = '' }: Command) => stdin === `ls -lan ${FOLDER}/hooks\n`
          ? host.hooks ?? { stdout: `sftp> ${stdin}${line('drwxr-xr-x', 'hooks/.')}\n` }
          : host.listing ?? listed(ENV, OVERRIDE, DATA),
      },
      { when: 'docker ps', answer: host.containers ?? {} },
      { when: /^ssh .* cd \S+ && cat compose\.yaml$/, answer: host.composeFile ?? {} },
    ]);
  }

  async function check(host: Host = {}) {
    const fake = fakeHost(host);
    const findings = await checkRemote(fake.run, INPUT);
    expect(fake.unscripted).toEqual([]);
    if (onHost) expect(JSON.stringify(findings)).not.toMatch(/ssh|sftp|package\.json/i);
    return findings;
  }

  /** The one finding called `name`. */
  async function finding(name: string, host: Host = {}) {
    const found = (await check(host)).filter((each) => each.name === name);
    expect(found).toHaveLength(1);
    return found[0]!;
  }

  /** The findings that are not `ok`, as `<name>: <status>`. */
  async function troubles(host: Host) {
    return (await check(host)).filter(({ status }) => status !== 'ok').map(({ name, status }) => `${name}: ${status}`);
  }

  describe('checkRemote', () => {
    it('finds no gap on a host that is ready', async () => {
      const findings = await check();

      expect(findings.map(({ name, status }) => `${name}: ${status}`)).toEqual([
        'docker: ok',
        'compose: ok',
        'proxy-network: ok',
        'app-folder: ok',
        'env-file: ok',
        'compose-override: ok',
        'unfinished-deploy: ok',
        'data-folder: ok',
        'build-cache: ok',
      ]);
    });

    it.skipIf(onHost)('only asks: three Docker reads, three constants and a file over ssh, and two listings', async () => {
      const { run, calls } = fakeHost(IN_A);
      await checkRemote(run, INPUT);

      expect(calls.map(({ program, args, stdin }) => [program, args.at(-1), stdin])).toEqual([
        ['docker', '{{.Server.Version}}', undefined],
        ['docker', 'proxy', undefined],
        ['ssh', REMOTE_COMMANDS.composeVersion, undefined],
        ['ssh', REMOTE_COMMANDS.daemonConfig, undefined],
        ['sftp', 'deploy-host', `ls -lan ${FOLDER}\n`],
        ['docker', expect.stringContaining('open-tomato.slot'), undefined],
        ['sftp', 'deploy-host', `ls -lan ${FOLDER}/hooks\n`],
        ['ssh', `cd ${FOLDER} && cat compose.yaml`, undefined],
        ['ssh', REMOTE_COMMANDS.appAccount, undefined],
      ]);
      expect(calls.every(({ timeoutMs }) => timeoutMs === QUICK_TIMEOUT_MS)).toBe(true);
      expect(calls.filter(({ program }) => program === 'docker').map(({ env }) => env?.['DOCKER_HOST'])).toEqual([
        'ssh://deploy-host',
        'ssh://deploy-host',
        'ssh://deploy-host',
      ]);
    });

    it.skipIf(!onHost)('asks the same on the host itself, with nothing over ssh', async () => {
      const { run, calls } = fakeHost(IN_A);
      await checkRemote(run, INPUT);

      const id = '{{.ID}}|{{.State}}|{{.Label "open-tomato.app"}}|{{.Label "open-tomato.role"}}|{{.Label "open-tomato.slot"}}|{{.Label "open-tomato.instance"}}|{{.Label "open-tomato.deploy"}}';
      expect(calls.map(({ program, args, cwd }) => [cwd, program, ...args])).toEqual([
        [undefined, 'docker', 'version', '--format', '{{.Server.Version}}'],
        [undefined, 'docker', 'network', 'inspect', '--format', '{{.Name}}', 'proxy'],
        [undefined, 'docker', 'compose', 'version'],
        [undefined, 'cat', '/etc/docker/daemon.json'],
        [undefined, 'ls', '-lan', `${FOLDER}/`],
        [undefined, 'docker', 'ps', '--all', '--no-trunc', '--filter', 'label=open-tomato.app=orders', '--format', id],
        [undefined, 'ls', '-lan', `${FOLDER}/hooks/`],
        [FOLDER, 'cat', 'compose.yaml'],
        [undefined, 'getent', 'passwd', '1000'],
      ]);
      expect(calls.every(({ timeoutMs, stdin }) => timeoutMs === QUICK_TIMEOUT_MS && stdin === undefined)).toBe(true);
      // The variables are there and undefined, so the runner removes them.
      expect(calls.filter(({ program }) => program === 'docker').map(({ env }) => env)).toEqual(Array.from({ length: 4 }, () => (
        { DOCKER_HOST: undefined, DOCKER_CONTEXT: undefined, BUILDX_BUILDER: undefined, GIT_AUTH_TOKEN: undefined }
      )));
      expect(calls.filter(({ program, env = {} }) => program === 'docker' && !('DOCKER_HOST' in env))).toEqual([]);
    });

    it('names every gap in one run, each with a fix', async () => {
      const host: Host = {
        docker: { exitCode: 1 },
        network: { exitCode: 1, stderr: 'Error response from daemon: network proxy not found\n' },
        compose: { exitCode: 1 },
        daemon: { stdout: '{}' },
        listing: listed(line('-rw-r--r--', 'compose.next.yaml')),
      };

      expect(await troubles(host)).toEqual([
        'docker: gap',
        'compose: gap',
        'proxy-network: gap',
        'env-file: gap',
        'compose-override: gap',
        'unfinished-deploy: gap',
        'data-folder: gap',
        'build-cache: warning',
      ]);
      for (const { status, fix } of await check(host)) expect(Boolean(fix)).toBe(status !== 'ok');
    });
  });

  describe('a host that cannot be reached', () => {
    it.skipIf(onHost)('is a gap that says so in every check, and stops none of them', async () => {
      const fake = fakeHost(UNREACHABLE);
      const findings = await checkRemote(fake.run, INPUT);

      // The account, the hooks and compose.yaml are asked for once the folder is listed, so this costs one time limit.
      expect(fake.calls).toHaveLength(6);
      expect(findings.map(({ name }) => name)).toEqual(['docker', 'compose', 'proxy-network', 'app-folder', 'containers', 'build-cache']);
      for (const { status, detail, fix } of findings) {
        expect(status).toBe('gap');
        expect(detail).toContain('ssh connection to the host failed');
        expect(fix).toContain('ssh deploy-host');
      }
      expect(JSON.stringify(findings)).not.toContain('192.0.2.10');
    });

    it.each([
      ['no answer in time', { exitCode: 124, stderr: 'ssh: stopped after 30000 ms without an end\n' }, 'did not answer in time'],
      ['a signal', { exitCode: 143, stderr: 'ssh: stopped by SIGTERM\n' }, 'was stopped before it answered'],
      ['a program missing here', { exitCode: 127, stderr: 'ssh: could not be started (ENOENT)\n' }, 'could not be started on this machine'],
    ])('tells %s from a check that failed', async (_what, answer, detail) => {
      const findings = await check({
        docker: answer, network: answer, compose: answer, account: answer, daemon: answer, listing: answer, containers: answer,
      });

      expect(findings).toHaveLength(6);
      for (const each of findings) expect(each).toMatchObject({ status: 'gap', detail: expect.stringContaining(detail) });
      expect(findings.map(({ fix = '' }) => /^run "([^"]*)"/.exec(fix)?.[1])).toEqual(onHost
        ? [
          'docker version',
          'docker compose version',
          'docker network inspect proxy',
          `ls -lan ${FOLDER}/`,
          'docker ps',
          'cat /etc/docker/daemon.json',
        ]
        : findings.map(() => 'ssh deploy-host'));
    });

    it.skipIf(!onHost)('has no meaning on the host itself, where 255 is a failure like any other', async () => {
      const failed = await check(UNREACHABLE);
      const plain: Answer = { exitCode: 1 };

      expect(failed).toEqual(await check({
        docker: plain, network: plain, compose: plain, account: plain, daemon: plain, listing: plain, containers: plain,
      }));
      expect(JSON.stringify(failed)).not.toContain('192.0.2.10');
    });
  });

  describe('docker and compose', () => {
    it('reports a Docker that does not answer over a working connection', async () => {
      const { status, detail, fix } = await finding('docker', { docker: { exitCode: 1, stderr: 'Cannot connect to the Docker daemon\n' } });

      expect(status).toBe('gap');
      expect(detail).toBe('Docker on the host did not answer');
      expect(fix).toContain(onHost
        ? 'until "docker version" prints'
        : 'until "ssh deploy-host docker version" prints');
    });

    it.each([1, 127])('reports a missing Compose that ends in %i', async (exitCode) => {
      const { status, detail } = await finding('compose', { compose: { exitCode, stderr: 'docker: not found\n' } });

      expect(status).toBe('gap');
      expect(detail).toContain('Docker Compose');
      expect(detail).not.toContain('connection');
    });
  });

  describe('the proxy network', () => {
    it.each([
      ['Error response from daemon: network proxy not found\n'],
      ['Error: No such network: proxy\n'],
    ])('is missing when Docker answers %j', async (stderr) => {
      const { status, detail, fix } = await finding('proxy-network', { network: { exitCode: 1, stdout: '\n', stderr } });

      expect(status).toBe('gap');
      expect(detail).toContain('no network named proxy');
      expect(fix).toContain('DEPLOY_PROXY_NETWORK');
    });

    it('is missing when the name only matched the ID of another network', async () => {
      expect(await finding('proxy-network', { network: { stdout: 'bridge\n' } })).toMatchObject({
        status: 'gap',
        detail: expect.stringContaining('no network named proxy'),
      });
    });

    it('is not called missing when Docker could not be asked', async () => {
      const stderr = 'error during connect: command [ssh] has exited with exit status 127: stderr=sh: docker: not found\n';
      const { status, detail, fix } = await finding('proxy-network', { network: { exitCode: 1, stderr } });

      expect(status).toBe('gap');
      expect(detail).toContain('Docker on the host did not answer');
      expect(detail).not.toContain('no network');
      expect(fix).toBe(`close the docker gap first, then ${onHost
        ? 'start the deploy again'
        : 'run the check again'}`);
    });
  });

  describe('the app\'s folder', () => {
    it('is reported missing together with everything it has to hold', async () => {
      const listing = onHost
        ? { exitCode: 2, stderr: `ls: cannot access '${FOLDER}/': No such file or directory\n` }
        : { exitCode: 1, stdout: `sftp> ls -lan ${FOLDER}\n`, stderr: `Can't ls: "${FOLDER}" not found\n` };

      expect(await troubles({ listing })).toEqual(['app-folder: gap', 'env-file: gap', 'compose-override: gap', 'data-folder: gap']);
      const { detail, fix } = await finding('app-folder', { listing });
      expect(detail).toContain(`${FOLDER} does not exist`);
      expect(fix).toContain(FOLDER);
    });

    it('claims nothing about its files when it cannot be read', async () => {
      const listing = onHost
        ? { exitCode: 2, stderr: `ls: cannot open directory '${FOLDER}/': Permission denied\n` }
        : { exitCode: 1, stderr: `remote readdir("${FOLDER}/"): Permission denied\n` };

      expect(await troubles({ listing })).toEqual(['app-folder: gap']);
      expect((await finding('app-folder', { listing })).detail).toContain('could not be listed');
      expect((await check({ listing })).map(({ name }) => name)).not.toContain('env-file');
    });

    it('is a gap when the path is a file, which sftp lists by itself and ls refuses', async () => {
      const listing = onHost
        ? { exitCode: 2, stderr: `ls: cannot access '${FOLDER}/': Not a directory\n` }
        : { stdout: `sftp> ls -lan ${FOLDER}\n${line('-rw-r--r--', '.env').replace('/.env', '')}\n` };

      expect(await troubles({ listing })).toEqual(['app-folder: gap']);
      expect((await finding('app-folder', { listing })).detail).toContain('is not a folder');
    });

    it.each([
      ['env-file', '.env', [OVERRIDE, DATA]],
      ['compose-override', 'compose.override.yaml', [ENV, DATA]],
      ['data-folder', 'data', [ENV, OVERRIDE]],
    ])('reports %s alone when %s is missing', async (name, file, entries) => {
      const listing = listed(...entries);

      expect(await troubles({ listing })).toEqual([`${name}: gap`]);
      const { detail, fix } = await finding(name, { listing });
      expect(detail).toContain(`has no ${file}`);
      expect(fix).toContain(`${FOLDER}/${file}`);
    });

    it('is not fooled by a file whose name ends in the one it looks for', async () => {
      const listing = listed(line('-rw-r--r--', 'old .env'), line('-rw-r--r--', 'compose.override.yaml.bak'), DATA);

      expect(await troubles({ listing })).toEqual(['env-file: gap', 'compose-override: gap']);
    });

    it('reports a folder in the place of a file', async () => {
      const listing = listed(line('drwxr-xr-x', '.env', 'root'), OVERRIDE, DATA);

      expect(await finding('env-file', { listing })).toMatchObject({ status: 'gap', detail: expect.stringContaining('is a folder') });
    });
  });

  describe('where the app stands', () => {
    it.each([
      ['before the first deploy', {}],
      ['with a running slot', IN_A],
      ['with the stopped containers of an earlier version', { ...IN_A, containers: { stdout: `${container('a')}${container('b', 'exited')}` } }],
    ])('is no gap %s', async (_when, host) => {
      expect(await troubles(host)).toEqual([]);
      expect(await finding('unfinished-deploy', host)).toEqual({ name: 'unfinished-deploy', status: 'ok', detail: 'no unfinished deploy is left' });
    });

    it('names a leftover compose.next.yaml and the second slot', async () => {
      const host: Host = {
        ...IN_A,
        listing: listed(ENV, OVERRIDE, DATA, COMPOSE, NEXT),
        containers: { stdout: `${container('a')}${container('b')}` },
      };

      expect(await troubles(host)).toEqual(['unfinished-deploy: gap']);
      const { detail, fix } = await finding('unfinished-deploy', host);
      expect(detail).toContain('compose.next.yaml');
      expect(detail).toContain('orders-b');
      expect(detail).toContain('did not finish');
      expect(fix).toContain(`${FOLDER}/compose.next.yaml`);
      expect(`${detail}${fix}`).not.toContain('orders-a');
    });

    it('names the file alone when the second slot has no container', async () => {
      const host: Host = { ...IN_A, listing: listed(ENV, OVERRIDE, DATA, COMPOSE, NEXT) };

      expect(await troubles(host)).toEqual(['unfinished-deploy: gap']);
      expect((await finding('unfinished-deploy', host)).fix).toContain(`${FOLDER}/compose.next.yaml`);
    });

    it.each<[string, string, Host]>([
      ['hooks', 'hooks cannot be listed', { ...IN_A, hooks: { exitCode: 1 } }],
      ['compose-file', 'compose.yaml has no header', { ...IN_A, composeFile: { stdout: 'name: orders\n' } }],
      ['containers', 'the slot that compose.yaml does not name runs', { ...IN_A, containers: { stdout: `${container('a')}${container('b')}` } }],
      ['containers', 'containers run without a compose.yaml', { containers: { stdout: container('a') } }],
      ['containers', 'Docker does not list the containers', { containers: { exitCode: 1 } }],
    ])('is a gap of %s when %s', async (name, _when, host) => {
      expect(await troubles(host)).toEqual([`${name}: gap`]);
      expect(await finding('unfinished-deploy', host)).toMatchObject({ status: 'ok' });
    });
  });

  describe('the data folder', () => {
    const NO_ACCOUNT: Answer = { exitCode: 2 };
    const CHOWN = `sudo chown -R 1000:1000 ${FOLDER}/data`;

    const data = (mode: string, owner: string) => listed(ENV, OVERRIDE, line(mode, 'data', owner));

    it.each([
      ['the owner shown by number', 'drwxr-xr-x', '1000', {}],
      ['the owner shown by name', 'drwx------', 'deploy', {}],
      ['the owner shown by number and no uid 1000 account', 'drwxr-xr-x', '1000', { account: NO_ACCOUNT }],
      ['another owner by name and a folder anyone can write', 'drwxrwxrwt', 'root', {}],
      ['another owner by number and a folder anyone can write', 'drwxrwxrwx', '0', {}],
      ['another owner who alone cannot write', 'dr-xr-xrwx', 'root', {}],
      ['an owner nobody could look up and a folder anyone can write', 'drwxrwxrwx', 'root', { account: NO_CONNECTION }],
      ['a sign after the mode', 'drwxr-xr-x+', '1000', {}],
    ])('passes with %s', async (_what, mode, owner, host) => {
      expect(await finding('data-folder', { ...host, listing: data(mode, owner) })).toMatchObject({ status: 'ok' });
    });

    it.each([
      ['another number', '0', {}],
      ['a number that starts the same', '10000', {}],
      ['another name', 'root', {}],
      ['a name and no uid 1000 account', 'deploy', { account: NO_ACCOUNT }],
      ['a name and an account line of another uid', 'deploy', { account: { stdout: 'deploy:x:1001:1000::/:/bin/sh\n' } }],
    ])('names the chown for %s', async (_what, owner, host) => {
      const { status, detail, fix } = await finding('data-folder', { ...host, listing: data('drwxr-xr-x', owner) });

      expect(status).toBe('gap');
      expect(detail).toContain('does not belong to uid 1000');
      expect(fix).toContain(CHOWN);
    });

    it.each([
      ['getent ended with 255', NO_CONNECTION, onHost
        ? 'could not be read'
        : 'ssh connection to the host failed'],
      ['the host has no getent', ...(onHost
        ? [{ exitCode: 127, stderr: 'getent: could not be started (ENOENT)\n' }, 'could not be started'] as const
        : [{ exitCode: 127, stderr: 'sh: getent: not found\n' }, 'could not be read'] as const)],
    ])('does not guess who a name is when %s', async (_what, account, reason) => {
      const { status, detail, fix } = await finding('data-folder', { account, listing: data('drwxr-xr-x', 'deploy') });

      expect(status).toBe('gap');
      expect(detail).toContain(reason);
      expect(detail).not.toContain('does not belong');
      expect(fix).toContain(CHOWN);
    });

    it('needs no account name for an owner shown by number', async () => {
      expect(await finding('data-folder', { account: NO_CONNECTION, listing: data('drwxr-xr-x', '1000') })).toMatchObject({ status: 'ok' });
    });

    it.each(['dr-xr-xr-x', 'drw-rwxrwx'])('names the chmod when uid 1000 owns it with the mode %s', async (mode) => {
      const { status, fix } = await finding('data-folder', { listing: data(mode, '1000') });

      expect(status).toBe('gap');
      expect(fix).toContain(`chmod u+rwx ${FOLDER}/data`);
      expect(fix).not.toContain('chown');
    });

    it('is a gap when data is a file', async () => {
      expect(await finding('data-folder', { listing: data('-rw-r--r--', '1000') })).toMatchObject({
        status: 'gap',
        detail: expect.stringContaining('is not a folder'),
      });
    });

    it('warns about a link, whose own owner says nothing about its target', async () => {
      const linked = listed(ENV, OVERRIDE, line('lrwxrwxrwx', onHost
        ? 'data -> /mnt/the data'
        : 'data', '1000'));
      expect(await finding('data-folder', { listing: linked })).toMatchObject({
        status: 'warning',
        detail: expect.stringContaining('is a link'),
      });
    });
  });

  describe('the build cache', () => {
    const gc = (value: unknown): Host => ({ daemon: { stdout: JSON.stringify({ builder: { gc: value } }) } });

    it.each([
      { enabled: true, defaultKeepStorage: '20GB' },
      { defaultKeepStorage: '20GB' },
      { enabled: true, defaultReservedSpace: '10GB' },
      { enabled: true, defaultMaxUsedSpace: '50%' },
      { enabled: true, policy: [{ all: true, keepStorage: '10GB' }] },
      { enabled: true, policy: [{ filter: ['unused-for=48h'] }, { maxUsedSpace: '10GB' }] },
      { enabled: true, policy: [{ reservedSpace: '10GB' }] },
      { Enabled: true, DefaultKeepStorage: '20GB' },
    ])('passes with a size in %j', async (value) => {
      expect(await finding('build-cache', gc(value))).toMatchObject({ status: 'ok' });
    });

    it.each([
      undefined,
      null,
      'on',
      {},
      { enabled: true },
      { enabled: false, defaultKeepStorage: '20GB' },
      { enabled: true, defaultKeepStorage: '' },
      { enabled: true, defaultKeepStorage: '0' },
      { enabled: true, defaultKeepStorage: 20 },
      { enabled: true, defaultMinFreeSpace: '20GB' },
      { enabled: true, policy: [] },
      { enabled: true, policy: [null, { filter: ['unused-for=48h'] }] },
      { enabled: true, policy: { keepStorage: '10GB' } },
    ])('warns when gc is %j', async (value) => {
      const { status, detail, fix } = await finding('build-cache', gc(value));

      expect(status).toBe('warning');
      expect(detail).toContain('no build cache size');
      expect(fix).toContain('defaultKeepStorage');
    });

    it.each(['[]', 'null', '"builder"', '{"gc":{"defaultKeepStorage":"20GB"}}'])('warns when the file holds %s', async (stdout) => {
      expect(await finding('build-cache', { daemon: { stdout } })).toMatchObject({ status: 'warning' });
    });

    it('warns about invalid JSON and repeats none of it', async () => {
      const { status, detail, fix } = await finding('build-cache', { daemon: { stdout: `{"proxies": ${SECRET}` } });

      expect(status).toBe('warning');
      expect(detail).toContain('not valid JSON');
      expect(`${detail}${fix}`).not.toContain('fake');
    });

    it.each(['No such file or directory', 'Permission denied'])('warns when the file cannot be read: %s', async (reason) => {
      const { status, detail } = await finding('build-cache', {
        daemon: { exitCode: 1, stderr: `cat: /etc/docker/daemon.json: ${reason}\n` },
      });

      expect(status).toBe('warning');
      expect(detail).toContain('could not be read');
    });
  });

  it('repeats nothing the host printed beside what it looks for', async () => {
    const planted: Host = {
      docker: { exitCode: 1, stderr: SECRET },
      network: { exitCode: 1, stderr: SECRET },
      compose: { exitCode: 1, stderr: SECRET },
      account: { exitCode: 1, stdout: SECRET, stderr: SECRET },
      daemon: { stdout: JSON.stringify({ proxies: { 'http-proxy': `http://deploy:${SECRET}@proxy.example.com` } }) },
      listing: listed(ENV, COMPOSE, HOOKS, line('-rw-r--r--', SECRET), line('drwxr-xr-x', 'data', SECRET)),
      containers: { stdout: SECRET },
      hooks: { exitCode: 1, stderr: SECRET },
      composeFile: { stdout: SECRET },
    };

    expect(JSON.stringify(await check(planted))).not.toContain(SECRET);
    expect(JSON.stringify(await check({ ...planted, listing: { exitCode: 1, stderr: SECRET } }))).not.toContain(SECRET);
  });
});
