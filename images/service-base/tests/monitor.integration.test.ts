import type { AddressInfo } from 'node:net';

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

/** Longer than any wait on a real process takes, and shorter than a test may. */
const WAIT_MS = 8000;
const TEST_TIMEOUT_MS = 30_000;

const MONITOR_FOLDER = fileURLToPath(new URL('../monitor', import.meta.url));
const SUPERVISOR_URL = new URL('../monitor/supervisor.ts', import.meta.url).href;

/** The timing of the checks where a test has to see the state change. The image's own takes 15 s a step. */
const FAST_CHECKS = { startingIntervalMs: 25, intervalMs: 25, timeoutMs: 250 };

const IDENTITY = { INSTANCE_ID: 'app-1', DEPLOY_ID: 'deploy-1', SERVICE_VERSION: '1.2.3' };

const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Runs `check` again and again until it no longer throws, and throws its last error after `WAIT_MS`. */
async function until(check: () => unknown): Promise<void> {
  const deadline = performance.now() + WAIT_MS;
  for (;;) {
    try {
      await check();
      return;
    } catch (error) {
      if (performance.now() > deadline) throw error;
    }
    await sleep(10);
  }
}

/** A port nothing listens on. */
async function freePort(): Promise<number> {
  const server = createServer();
  server.listen(0);
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, 'close');
  return port;
}

/** An app whose `db:migrate` and `serve` run this code, removed with the test. */
async function createApp(serve: string, migrate = ''): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), 'service-base-monitor-'));
  cleanups.push(() => rm(folder, { recursive: true, force: true }));
  const scripts = { 'db:migrate': 'bun migrate.mjs', serve: 'bun serve.mjs' };
  await writeFile(join(folder, 'package.json'), JSON.stringify({ name: 'app', scripts }));
  await writeFile(join(folder, 'migrate.mjs'), `console.log('migrate ran');\n${migrate}`);
  await writeFile(join(folder, 'serve.mjs'), serve);
  return folder;
}

/** The environment of a monitor on free ports. */
async function createEnv(extra: Record<string, string> = {}) {
  const monitorPort = await freePort();
  const servicePort = await freePort();
  const env: Record<string, string | undefined> = {
    ...process.env,
    INSTANCE_ID: undefined,
    DEPLOY_ID: undefined,
    SERVICE_VERSION: undefined,
    MONITOR_PORT: String(monitorPort),
    PORT: String(servicePort),
    ...extra,
  };
  return { env, monitorPort, servicePort };
}

/** Starts `bun` in the monitor's folder, as the image does, and collects what it writes. Ended with the test. */
function startBun(args: readonly string[], env: Record<string, string | undefined>) {
  const child = spawn('bun', args, { cwd: MONITOR_FOLDER, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const output = { stdout: '', stderr: '' };
  child.stdout.setEncoding('utf8').on('data', (text: string) => {
    output.stdout += text;
  });
  child.stderr.setEncoding('utf8').on('data', (text: string) => {
    output.stderr += text;
  });
  const closed = once(child, 'close');
  // A stop first, so that the monitor takes its service with it. The kill is for one that hangs.
  cleanups.push(async () => {
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
    await closed;
    clearTimeout(timer);
  });
  const said = (text: string): Promise<void> => until(() => expect(output.stdout).toContain(text));
  return { child, output, closed, said };
}

/** Starts the monitor's own entry over an app, for the `serve` role. */
const startEntry = (folder: string, env: Record<string, string | undefined>) => startBun([join(MONITOR_FOLDER, 'main.ts'), folder, 'serve'], env);

/** Starts a whole monitor whose checks are timed by `FAST_CHECKS`, in a process of its own. */
function startFastMonitor(folder: string, env: Record<string, string | undefined>) {
  const script = `
    import { supervise } from ${JSON.stringify(SUPERVISOR_URL)};
    const { env, stdout, stderr } = process;
    process.exitCode = await supervise('serve', {
      folder: ${JSON.stringify(folder)}, env, stdout, stderr, checks: ${JSON.stringify(FAST_CHECKS)},
    });
  `;
  return startBun(['-e', script], env);
}

/** The JSON lines of the monitor's own in `text`. */
function records(text: string): Record<string, unknown>[] {
  return text.split('\n')
    .filter((line) => line.startsWith('{"level"'))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** The samples of a metrics body, by name and labels as they are written. */
function samples(body: string): Record<string, number> {
  const lines = body.split('\n').filter((line) => line !== '' && !line.startsWith('#'));
  return Object.fromEntries(lines.map((line) => {
    const end = line.lastIndexOf(' ');
    return [line.slice(0, end), Number(line.slice(end + 1))];
  }));
}

interface Status {
  readonly role: string;
  readonly instance: string;
  readonly deploy: string;
  readonly version: string;
  readonly state: string;
  readonly readySeconds: number | null;
  readonly lastResult: { passed: boolean; status: number | null; error: string | null } | null;
}

/** The monitor's three endpoints, as a client sees them. */
function readSide(monitorPort: number) {
  const get = (path: string): Promise<Response> => fetch(`http://localhost:${monitorPort}${path}`);
  const status = async (): Promise<Status> => await (await get('/status')).json() as Status;

  /** Waits for `/status` to match, which shows the state and the check that led to it. */
  const reached = (expected: object): Promise<void> => until(async () => {
    expect(await status()).toMatchObject(expected);
  });

  /**
   * Holds `/health` and `/metrics` to what `/status` says. The state must be one
   * that stays while it is read, which every state the test waits for is.
   */
  async function agrees(state: string): Promise<Record<string, number>> {
    const health = await get('/health');
    expect([health.status, await health.json()]).toEqual([
      state === 'up'
        ? 200
        : 503,
      { state },
    ]);
    const found = await status();
    expect(found.state).toBe(state);
    const metrics = samples(await (await get('/metrics')).text());
    const { role, instance, deploy, version, readySeconds, lastResult } = found;
    expect(metrics.open_tomato_service_up).toBe(Number(state === 'up'));
    expect(metrics.open_tomato_service_ready_seconds).toBe(readySeconds ?? undefined);
    expect(metrics[`open_tomato_service_info{role="${role}",instance="${instance}",deploy="${deploy}",version="${version}"}`]).toBe(1);
    const successes = metrics['open_tomato_service_health_checks_total{result="success"}'] ?? Number.NaN;
    const failures = metrics['open_tomato_service_health_checks_total{result="failure"}'] ?? Number.NaN;
    expect(successes > 0).toBe(readySeconds !== null);
    expect(successes + failures > 0).toBe(lastResult !== null);
    if (lastResult !== null) {
      expect(lastResult.passed
        ? successes
        : failures).toBeGreaterThan(0);
    }
    return metrics;
  }

  return { get, status, reached, agrees };
}

/** A migration that ends once the test writes `migrated` in the app's folder. */
const HELD_MIGRATION = `
  import { existsSync } from 'node:fs';
  const timer = setInterval(() => {
    if (existsSync('migrated')) clearInterval(timer);
  }, 10);
`;

/**
 * Answers `/health/ready` by what the test last wrote in `ready`: a status, or
 * `hang` for no answer, or `close` to stop listening. Its other health paths
 * always answer `200`, so a monitor that asked one of them would be up too soon.
 * A stop takes it a second.
 */
const SWITCHED_SERVICE = `
  import { existsSync, readFileSync } from 'node:fs';
  import { createServer } from 'node:http';
  const mode = () => existsSync('ready') ? readFileSync('ready', 'utf8') : '503';
  const server = createServer((request, response) => {
    const now = request.url === '/health/ready' ? mode() : '200';
    if (now === 'hang') return;
    response.writeHead(Number(now) || 503, { connection: 'close' }).end();
  });
  server.listen(Number(process.env.PORT), () => console.log('listening'));
  const timer = setInterval(() => {
    if (mode() !== 'close') return;
    clearInterval(timer);
    server.close();
    server.closeAllConnections();
    console.log('closed');
  }, 10);
  process.on('SIGTERM', () => setTimeout(() => process.exit(0), 1000));
  setInterval(() => {}, 1000);
`;

describe('the health of a whole monitor', { timeout: TEST_TIMEOUT_MS }, () => {
  it('follows /health/ready through every state, with /metrics agreeing with /status', async () => {
    const folder = await createApp(SWITCHED_SERVICE, HELD_MIGRATION);
    const { env, monitorPort } = await createEnv(IDENTITY);
    const { child, closed, said } = startFastMonitor(folder, env);
    const { reached, agrees } = readSide(monitorPort);
    const ready = (mode: string): Promise<void> => writeFile(join(folder, 'ready'), mode);

    // Starting: first the migration, then a service that is not ready.
    await said('migrate ran');
    await reached({ state: 'starting', lastResult: null });
    await agrees('starting');

    await writeFile(join(folder, 'migrated'), '');
    await reached({ state: 'starting', lastResult: { passed: false, status: 503 } });
    await agrees('starting');

    await ready('200');
    await reached({ state: 'up' });
    await agrees('up');

    await ready('503');
    await reached({ state: 'unhealthy', lastResult: { status: 503 } });
    await agrees('unhealthy');

    await ready('200');
    await reached({ state: 'up' });

    // The service takes the request and never answers it.
    await ready('hang');
    await reached({ state: 'unhealthy', lastResult: { status: null, error: 'no answer within 250 ms' } });
    await agrees('unhealthy');

    await ready('200');
    await reached({ state: 'up' });

    // Nothing listens any more.
    await ready('close');
    await said('closed');
    await reached({ state: 'unhealthy', lastResult: { status: null, error: 'ECONNREFUSED' } });
    await agrees('unhealthy');

    child.kill('SIGTERM');
    await reached({ state: 'stopping' });
    const first = await agrees('stopping');
    await sleep(100);
    // No check is counted once the stop is asked for.
    expect(await agrees('stopping')).toEqual(first);
    expect(await closed).toEqual([0, null]);
  });
});

describe('a child that exits with 3', { timeout: TEST_TIMEOUT_MS }, () => {
  it('gives one crash record with its last stderr lines, and the monitor exits with 3', async () => {
    const serve = `
      for (let line = 1; line <= 80; line += 1) console.error('err ' + line);
      process.exit(3);
    `;
    const { env } = await createEnv();

    const { output, closed } = startEntry(await createApp(serve), env);

    expect(await closed).toEqual([3, null]);
    const found = records(output.stderr);
    expect(found).toEqual([expect.objectContaining({ phase: 'run', exitCode: 3, signal: null })]);
    // The record is the last line, and holds the 50 lines written before it.
    const written = output.stderr.trimEnd().split('\n');
    expect(written.at(-1)).toMatch(/^\{"level":50,/);
    expect(found[0]?.stderr).toEqual(written.slice(0, -1).slice(-50));
    expect(found[0]?.stderr).toContain('err 80');
  });
});

describe('a stop', { timeout: TEST_TIMEOUT_MS }, () => {
  /** Holds `/slow` until 300 ms after SIGTERM, takes no new request by then, and ends with 7 once it is answered. */
  const serve = `
    import { createServer } from 'node:http';
    let held;
    const server = createServer((request, response) => {
      if (request.url !== '/slow') return response.writeHead(200, { connection: 'close' }).end();
      held = response;
      console.log('holding');
    });
    process.on('SIGTERM', () => {
      console.log('got SIGTERM');
      server.close(() => {
        console.log('drained');
        process.exit(7);
      });
      setTimeout(() => held.writeHead(200, { connection: 'close' }).end('finished'), 300);
    });
    server.listen(Number(process.env.PORT), () => console.log('listening'));
  `;

  it('reaches the service, lets an open request finish and ends with its code', async () => {
    const { env, monitorPort, servicePort } = await createEnv();
    const { child, output, closed, said } = startEntry(await createApp(serve), env);
    await readSide(monitorPort).reached({ state: 'up' });

    const answer = fetch(`http://localhost:${servicePort}/slow`).then(async (response) => response.text());
    // Handled here too, so that a failure before the await below is not reported on its own.
    answer.catch(() => undefined);
    await said('holding');
    child.kill('SIGTERM');

    expect(await answer).toBe('finished');
    expect(await closed).toEqual([7, null]);
    expect(output.stdout).toBe('migrate ran\nlistening\nholding\ngot SIGTERM\ndrained\n');
    expect(records(output.stderr)).toEqual([]);
  });
});

describe('the output of the service', { timeout: TEST_TIMEOUT_MS }, () => {
  it('holds 1000 numbered lines of each stream once each and in order', async () => {
    // Padded, so that each stream carries more than a pipe holds.
    const serve = `
      for (let line = 1; line <= 1000; line += 1) {
        console.log(('out ' + line + ' ').padEnd(200, '.'));
        console.error(('err ' + line + ' ').padEnd(200, '.'));
      }
    `;
    const { env } = await createEnv();
    const numbered = (name: string): string[] => Array.from({ length: 1000 }, (_, index) => `${name} ${index + 1} `.padEnd(200, '.'));

    const { output, closed } = startEntry(await createApp(serve), env);

    expect(await closed).toEqual([0, null]);
    const lines = (text: string, name: string): string[] => text.split('\n').filter((line) => line.startsWith(`${name} `));
    expect(lines(output.stdout, 'out')).toEqual(numbered('out'));
    expect(lines(output.stderr, 'err')).toEqual(numbered('err'));
  });
});

describe('a taken MONITOR_PORT', { timeout: TEST_TIMEOUT_MS }, () => {
  it('stops the entry with an error naming it, and starts no child', async () => {
    const server = createServer().listen(0);
    await once(server, 'listening');
    cleanups.push(() => new Promise((resolve) => {
      server.close(resolve);
    }));
    const { port } = server.address() as AddressInfo;
    // Each script would leave a file behind.
    const mark = (name: string): string => `import { writeFileSync } from 'node:fs'; writeFileSync('${name}', '');`;
    const folder = await createApp(mark('served'), mark('migrated'));
    const { env } = await createEnv({ MONITOR_PORT: String(port) });

    const { output, closed } = startEntry(folder, env);

    expect(await closed).toEqual([1, null]);
    expect(output).toEqual({ stdout: '', stderr: `MONITOR_PORT ${port} is already in use\n` });
    await expect(access(join(folder, 'migrated'))).rejects.toThrow('ENOENT');
    await expect(access(join(folder, 'served'))).rejects.toThrow('ENOENT');
  });
});
