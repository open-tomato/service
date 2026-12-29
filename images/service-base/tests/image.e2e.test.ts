// End-to-end run of the built image: the fixture app in both roles, under Docker.
//
// With SERVICE_BASE_E2E other than `1` the file prints SKIPPED_NOTICE and passes. With it set, Docker
// must answer and the packages must already be built (`bun run build`): the test bundles the app from
// their `dist/`, so the image installs nothing.
//
// The tests of one container run in order, and the last one stops it. Every wait has a named timeout.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/** What the file prints, and passes on, when the run is not asked for. */
const SKIPPED_NOTICE = 'service-base e2e: skipped (SERVICE_BASE_E2E is not 1)';

/** The only value of SERVICE_BASE_E2E that runs the end-to-end test. */
const ENABLED_VALUE = '1';

/** The notice to print when the run is not asked for; `undefined` when it is. */
function skipNotice(env: Readonly<Record<string, string | undefined>>): string | undefined {
  return env.SERVICE_BASE_E2E === ENABLED_VALUE
    ? undefined
    : SKIPPED_NOTICE;
}

const IMAGE_FOLDER = fileURLToPath(new URL('..', import.meta.url));
const FIXTURE_FOLDER = fileURLToPath(new URL('./fixtures/app', import.meta.url));

/** Milliseconds one image build gets, the pull of the Bun image included. */
const BUILD_TIMEOUT_MS = 300_000;
/** Milliseconds `bun build` gets to bundle the fixture. */
const BUNDLE_TIMEOUT_MS = 60_000;
/** Milliseconds any other `docker` command gets, `docker stop` with its 10 s of grace included. */
const DOCKER_TIMEOUT_MS = 30_000;
/** Milliseconds Docker gets to call a container healthy: four of the image's check intervals. */
const HEALTHY_TIMEOUT_MS = 60_000;
/** Milliseconds a container gets to exit by itself, or a line to reach its log. */
const LOG_TIMEOUT_MS = 20_000;
/** Milliseconds one HTTP request gets, the slow one included. */
const REQUEST_TIMEOUT_MS = 15_000;
/** Milliseconds between two looks at a container. */
const POLL_MS = 100;
/** The budget of the setup, and of one test: more than all the waits inside it. */
const SETUP_TIMEOUT_MS = BUNDLE_TIMEOUT_MS + 2 * BUILD_TIMEOUT_MS;
const TEST_TIMEOUT_MS = HEALTHY_TIMEOUT_MS + 4 * DOCKER_TIMEOUT_MS;

/** A stop takes less than this, which is also when `docker stop` kills by default. */
const STOP_LIMIT_MS = 10_000;

/** The codes the fixture's two services end with by themselves, so that neither can come from the monitor. */
const SERVICE_CODES = { serve: 5, mcp: 6 } as const;

/** Unique to this run: the name of its images, and the label of its containers. */
const RUN = `service-base-e2e-${randomUUID().slice(0, 8)}`;
const BASE_IMAGE = `${RUN}:base`;
const APP_IMAGE = `${RUN}:app`;

const execute = promisify(execFile);

/** Runs `docker`, and rejects with its stderr when it fails or takes longer than `timeout`. */
const docker = (args: readonly string[], timeout = DOCKER_TIMEOUT_MS) => execute('docker', args, { timeout, maxBuffer: 2 ** 24 });

/** Runs `check` again and again until it no longer throws, and throws its last error after `ms`. */
async function until<T>(ms: number, check: () => Promise<T>): Promise<T> {
  const deadline = performance.now() + ms;
  for (;;) {
    try {
      return await check();
    } catch (error) {
      if (performance.now() > deadline) throw error;
    }
    await sleep(POLL_MS);
  }
}

/** What `docker inspect` says of a container, as far as the tests read it. */
interface ContainerState {
  readonly Status: string;
  readonly ExitCode: number;
  readonly Health: { readonly Status: string };
}

/** One JSON line of a container's log: the service's own, or the monitor's crash record. */
type LogRecord = Readonly<Record<string, unknown>>;

/** The JSON lines in `text`. */
function records(text: string): LogRecord[] {
  return text.split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line) as LogRecord);
}

/** Starts the app image as a compose file with `init: true` does, its ports open to this machine only. */
async function startContainer(role: 'serve' | 'mcp', env: Readonly<Record<string, string>> = {}) {
  const { address } = await lookup('localhost', { family: 4 });
  const { stdout } = await docker([
    'run', '--init', '--detach', '--label', RUN,
    ...[3000, 3900].flatMap((port) => ['--publish', `${address}::${port}`]),
    ...Object.entries(env).flatMap(([name, value]) => ['--env', `${name}=${value}`]),
    APP_IMAGE, role,
  ]);
  const id = stdout.trim();

  const state = async (): Promise<ContainerState> => {
    const { stdout: text } = await docker(['inspect', '--format', '{{json .State}}', id]);
    return JSON.parse(text) as ContainerState;
  };
  const logs = () => docker(['logs', id]);

  return {
    state,
    logs,

    /** Runs a shell line in the container, as the image's own user. */
    sh: async (line: string): Promise<string> => (await docker(['exec', id, 'sh', '-c', line])).stdout,

    /** Asks one of the container's ports for `path`. */
    get: async (port: 3000 | 3900, path: string): Promise<Response> => {
      const { stdout: bound } = await docker(['port', id, `${port}/tcp`]);
      const published = bound.trim().split(':')
        .at(-1);
      return fetch(`http://localhost:${published}${path}`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    },

    /** Waits until Docker's own health check has passed. */
    healthy: () => until(HEALTHY_TIMEOUT_MS, async () => {
      const { Status, Health } = await state();
      const { stdout: out, stderr } = await logs();
      expect({ Status, health: Health.Status }, `${out}${stderr}`).toEqual({ Status: 'running', health: 'healthy' });
    }),

    /** Waits until the container has ended by itself, and gives its exit code. */
    ended: () => until(LOG_TIMEOUT_MS, async () => {
      const { Status, ExitCode } = await state();
      expect(Status).toBe('exited');
      return ExitCode;
    }),

    /** Waits until the service has written this message. */
    said: (msg: string) => until(LOG_TIMEOUT_MS, async () => {
      expect(records((await logs()).stdout)).toContainEqual(expect.objectContaining({ msg }));
    }),

    /** Stops the container with Docker's default grace, and gives the time it took and the code it ended with. */
    stop: async () => {
      const begun = performance.now();
      await docker(['stop', id]);
      const ms = Math.round(performance.now() - begun);
      const { ExitCode: code } = await state();
      // The measured stop time is a result of the run, wanted in its log.
      console.log(`service-base e2e: ${role} stopped in ${ms} ms with code ${code}`);
      return { ms, code };
    },
  };
}

type Container = Awaited<ReturnType<typeof startContainer>>;

/** Lists what the run left in Docker: its containers and its images. */
async function leftovers(): Promise<{ containers: string[]; images: string[] }> {
  const lines = (text: string): string[] => text.split('\n').filter((line) => line !== '');
  const containers = await docker(['ps', '--all', '--quiet', '--filter', `label=${RUN}`]);
  const images = await docker(['image', 'ls', '--format', '{{.Repository}}:{{.Tag}}', '--filter', `reference=${RUN}`]);
  return { containers: lines(containers.stdout), images: lines(images.stdout) };
}

/** Bundles the fixture app into `folder`, with the files an app can hold to reach a Bun started there. */
async function bundleApp(folder: string): Promise<void> {
  const entries = ['serve.ts', 'mcp.ts', 'migrate.ts', 'preload.ts'].map((name) => join(FIXTURE_FOLDER, name));
  await execute('bun', ['build', '--target=bun', '--outdir', folder, ...entries], {
    cwd: IMAGE_FOLDER,
    // `bun build` writes the value of NODE_ENV into the bundle, and vitest's own is `test`.
    env: { ...process.env, NODE_ENV: 'production' },
    timeout: BUNDLE_TIMEOUT_MS,
  });
  for (const name of ['Dockerfile', 'package.json', 'bunfig.toml']) await cp(join(FIXTURE_FOLDER, name), join(folder, name));
  // Written here, since git ignores every `.env`.
  await writeFile(join(folder, '.env'), 'INSTANCE_ID=from-dotenv\n');
}

const notice = skipNotice(process.env);
if (notice !== undefined) {
  // The skipped line is this test's whole output when it is not asked for.
  console.log(notice);
}

describe('the skipped branch', () => {
  it.each([undefined, '', '0', 'true', ' 1', '11'])('skips when SERVICE_BASE_E2E is %j', (value) => {
    expect(skipNotice({ SERVICE_BASE_E2E: value })).toBe(SKIPPED_NOTICE);
  });

  it('runs when SERVICE_BASE_E2E is exactly 1', () => {
    expect(skipNotice({ SERVICE_BASE_E2E: '1' })).toBeUndefined();
  });
});

describe.skipIf(notice !== undefined)('the base image', { timeout: TEST_TIMEOUT_MS }, () => {
  let appFolder: string | undefined;

  beforeAll(async () => {
    appFolder = await mkdtemp(join(tmpdir(), 'service-base-e2e-'));
    await bundleApp(appFolder);
    await docker(['build', '--tag', BASE_IMAGE, IMAGE_FOLDER], BUILD_TIMEOUT_MS);
    await docker(['build', '--tag', APP_IMAGE, '--build-arg', `BASE=${BASE_IMAGE}`, appFolder], BUILD_TIMEOUT_MS);
  }, SETUP_TIMEOUT_MS);

  afterAll(async () => {
    if (appFolder !== undefined) await rm(appFolder, { recursive: true, force: true });
    const { containers, images } = await leftovers();
    if (containers.length > 0) await docker(['rm', '--force', '--volumes', ...containers]);
    if (images.length > 0) await docker(['image', 'rm', '--force', ...images]);
    expect(await leftovers()).toEqual({ containers: [], images: [] });
  }, 6 * DOCKER_TIMEOUT_MS);

  describe('as serve', () => {
    let container: Container;

    beforeAll(async () => {
      container = await startContainer('serve');
      await container.healthy();
    }, TEST_TIMEOUT_MS);

    it('migrates once, before it serves', async () => {
      const { stdout } = await container.logs();
      const steps = records(stdout).map(({ msg }) => msg)
        .filter((msg) => msg === 'migrated' || msg === 'started');

      expect(steps).toEqual(['migrated', 'started']);
      expect(await container.sh('cat data/migrations.txt')).toBe('migrated\n');
    });

    it('answers on the service\'s port and on the monitor\'s', async () => {
      expect((await container.get(3000, '/health/ready')).status).toBe(200);
      const status = await container.get(3900, '/status');
      expect(await status.json()).toMatchObject({ role: 'serve', state: 'up' });
    });

    it('keeps the app\'s bunfig.toml and .env out of the monitor', async () => {
      const preloaded = await container.sh('cat data/preloaded.txt');
      const status = await container.get(3900, '/status');

      // The app's own scripts load both files, so either could have reached the monitor and its health check.
      expect(preloaded).toBe('/app/migrate.js\n/app/serve.js\n');
      const started = records((await container.logs()).stdout).find(({ msg }) => msg === 'started');
      expect(started).toMatchObject({ instanceId: 'from-dotenv' });
      expect(await status.json()).toMatchObject({ instance: null });
    });

    it('gives the monitor to root, and the user bun only /app/data', async () => {
      const monitorFiles = '/opt/service-monitor /usr/local/bin/service-monitor /usr/local/bin/service-health';
      const listed = await container.sh(`find ${monitorFiles} -printf '%u:%g %p\\n'`);
      const owned = listed.trim().split('\n');

      expect(owned).toEqual(expect.arrayContaining([
        'root:root /opt/service-monitor',
        'root:root /opt/service-monitor/main.ts',
        'root:root /usr/local/bin/service-monitor',
        'root:root /usr/local/bin/service-health',
      ]));
      expect(owned.filter((line) => !line.startsWith('root:root '))).toEqual([]);

      expect(await container.sh('id --user --name')).toBe('bun\n');
      expect(await container.sh('touch data/probe && rm data/probe && echo written')).toBe('written\n');
      expect(await container.sh(`find ${monitorFiles} /usr/local/bin -maxdepth 1 -writable`)).toBe('');
      await expect(container.sh('echo >> /opt/service-monitor/main.ts')).rejects.toThrow('Permission denied');
      await expect(container.sh('touch /opt/service-monitor/probe')).rejects.toThrow('Permission denied');
      await expect(container.sh('rm -f /usr/local/bin/service-monitor')).rejects.toThrow('Permission denied');
    });

    it('finishes an open request across docker stop, and ends in time with the service\'s code', async () => {
      let answeredAt = 0;
      const answer = container.get(3000, '/slow').then(async (response) => {
        const body: unknown = await response.json();
        answeredAt = performance.now();
        return { status: response.status, body };
      });
      // Handled here too, so that a failure before the await below is not reported on its own.
      answer.catch(() => undefined);
      await container.said('slow request taken');

      const stoppedAt = performance.now();
      const { ms, code } = await container.stop();

      expect(await answer).toEqual({ status: 200, body: { finished: true } });
      expect(answeredAt).toBeGreaterThan(stoppedAt);
      expect(code).toBe(SERVICE_CODES.serve);
      expect(ms).toBeLessThan(STOP_LIMIT_MS);
      const { stdout, stderr } = await container.logs();
      const order = records(stdout).map(({ msg }) => msg)
        .filter((msg) => msg === 'shutdown initiated' || msg === 'slow request answered');
      expect(order).toEqual(['shutdown initiated', 'slow request answered']);
      expect(stderr).not.toContain('"domain":"Monitor"');
    });
  });

  describe('as mcp', () => {
    let container: Container;

    beforeAll(async () => {
      container = await startContainer('mcp');
      await container.healthy();
    }, TEST_TIMEOUT_MS);

    it('never migrates, and serves over HTTP', async () => {
      const messages = records((await container.logs()).stdout);

      expect(messages).toContainEqual(expect.objectContaining({ msg: 'started', transport: 'http' }));
      expect(messages).not.toContainEqual(expect.objectContaining({ msg: 'migrated' }));
      expect(await container.sh('ls data')).toBe('preloaded.txt\n');
      expect(await container.sh('cat data/preloaded.txt')).toBe('/app/mcp.js\n');
      const status = await container.get(3900, '/status');
      expect(await status.json()).toMatchObject({ role: 'mcp', state: 'up', instance: null });
    });

    it('ends in time on docker stop, with the service\'s code', async () => {
      const { ms, code } = await container.stop();

      expect(code).toBe(SERVICE_CODES.mcp);
      expect(ms).toBeLessThan(STOP_LIMIT_MS);
      expect((await container.logs()).stderr).not.toContain('"domain":"Monitor"');
    });
  });

  describe('with a migration that fails', () => {
    it('writes a crash record of the phase migrate, and never serves', async () => {
      const container = await startContainer('serve', { MIGRATE_EXIT_CODE: '4', DEPLOY_ID: 'deploy-1' });

      expect(await container.ended()).toBe(4);
      const { stdout, stderr } = await container.logs();
      const crashes = records(stderr).filter(({ domain }) => domain === 'Monitor');
      expect(crashes).toEqual([expect.objectContaining({
        role: 'serve',
        deploy: 'deploy-1',
        phase: 'migrate',
        exitCode: 4,
        signal: null,
        stderr: expect.arrayContaining(['the migration failed']),
      })]);
      expect(records(stdout).map(({ msg }) => msg)).not.toContain('started');
    });
  });
});
