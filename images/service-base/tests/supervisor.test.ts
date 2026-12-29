import type { AddressInfo } from 'node:net';

import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { Writable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';

import { afterEach, describe, expect, it } from 'vitest';

import { SettingsError } from '../monitor/settings.js';
import { supervise } from '../monitor/supervisor.js';

/** Longer than any wait on a real process takes, and shorter than a test may. */
const WAIT_MS = 8000;
const TEST_TIMEOUT_MS = 20_000;

const SCRIPT_NAMES = { migrate: 'db:migrate', serve: 'serve', mcp: 'mcp' } as const;

/** The code each script of an app runs. A script left out only says that it ran. */
type AppCode = Partial<Record<keyof typeof SCRIPT_NAMES, string>>;

/** Answers `200` on the port `variable` names, and says so. */
const listenOn = (variable: string): string => `
  import { createServer } from 'node:http';
  const server = createServer((request, response) => response.end('{}'));
  server.listen(Number(process.env.${variable}), () => console.log('listening'));
`;

/** Waits for signals, naming each, and ends with `code` 300 ms after the first. */
const endOnSignal = (code: number): string => `
  let ending = false;
  for (const name of ['SIGTERM', 'SIGINT']) {
    process.on(name, () => {
      console.log('got ' + name);
      if (ending) return;
      ending = true;
      setTimeout(() => {
        console.log('drained');
        process.exit(${code});
      }, 300);
    });
  }
  setInterval(() => {}, 1000);
`;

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

class Collector extends Writable {
  text = '';

  override _write(chunk: { toString(): string }, _encoding: BufferEncoding, done: () => void): void {
    this.text += chunk.toString();
    done();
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

/** A folder with a `package.json` whose scripts run `code`, removed with the test. */
async function createApp(code: AppCode): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), 'service-base-app-'));
  cleanups.push(() => rm(folder, { recursive: true, force: true }));
  const scripts: Record<string, string> = {};
  for (const name of ['migrate', 'serve', 'mcp'] as const) {
    scripts[SCRIPT_NAMES[name]] = `bun ${name}.mjs`;
    await writeFile(join(folder, `${name}.mjs`), `console.log('${name} ran');\n${code[name] ?? ''}`);
  }
  await writeFile(join(folder, 'package.json'), JSON.stringify({ name: 'app', scripts }));
  return folder;
}

/** The environment of a monitor on free ports, with no identity but the one in `extra`. */
async function createEnv(extra: Record<string, string> = {}) {
  const monitorPort = await freePort();
  const servicePort = await freePort();
  const env: Record<string, string | undefined> = {
    ...process.env,
    INSTANCE_ID: undefined,
    DEPLOY_ID: undefined,
    SERVICE_VERSION: undefined,
    MCP_TRANSPORT: undefined,
    MONITOR_PORT: String(monitorPort),
    PORT: String(servicePort),
    HEALTH_PORT: String(servicePort),
    ...extra,
  };
  return { env, monitorPort };
}

/** The JSON lines of the monitor's own in `text`. */
function records(text: string): Record<string, unknown>[] {
  return text.split('\n')
    .filter((line) => line.startsWith('{"level"'))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

interface Setup {
  readonly role?: string;
  readonly env?: Record<string, string>;
  /** Runs there in place of the app's folder. */
  readonly folder?: string;
}

/** Starts a supervisor over an app that runs `code`, stopped with the test. */
async function start(code: AppCode, { role = 'serve', env: extra, folder }: Setup = {}) {
  const { env, monitorPort } = await createEnv(extra);
  const stdout = new Collector();
  const stderr = new Collector();
  const signals = new EventEmitter();
  const ended = supervise(role, {
    folder: folder ?? await createApp(code),
    env,
    stdout,
    stderr,
    signals,
    checks: { startingIntervalMs: 20, intervalMs: 20 },
  });
  cleanups.push(async () => {
    signals.emit('SIGTERM', 'SIGTERM');
    await ended.catch(() => undefined);
  });
  const said = (text: string): Promise<void> => until(() => expect(stdout.text).toContain(text));
  const status = async (): Promise<Record<string, unknown>> => {
    const response = await fetch(`http://localhost:${monitorPort}/status`);
    return await response.json() as Record<string, unknown>;
  };
  const reached = (state: string): Promise<void> => until(async () => {
    expect(await status()).toMatchObject({ state });
  });
  const signal = (name: 'SIGTERM' | 'SIGINT'): void => {
    signals.emit(name, name);
  };
  return { ended, stdout, stderr, signals, signal, said, status, reached, monitorPort };
}

describe('the roles', { timeout: TEST_TIMEOUT_MS }, () => {
  it('migrates, then serves, and is up once the service is ready', async () => {
    const { ended, stdout, stderr, signal, said, reached } = await start({ serve: listenOn('PORT') });

    await reached('up');
    // The service can answer a check before it has printed, and the signal ends it at once.
    await said('listening');
    signal('SIGTERM');
    await ended;

    expect(stdout.text).toBe('migrate ran\nserve ran\nlistening\n');
    expect(records(stderr.text)).toEqual([]);
  });

  it('asks for no health during the migration', async () => {
    const migrate = `
      import { createServer } from 'node:http';
      let asked = 0;
      const server = createServer((request, response) => { asked += 1; response.end('{}'); });
      server.listen(Number(process.env.PORT), () => setTimeout(() => {
        console.log('asked ' + asked);
        process.exit(0);
      }, 400));
    `;
    const { said, reached, status } = await start({ migrate, serve: listenOn('PORT') });

    await said('migrate ran');
    expect(await status()).toMatchObject({ state: 'starting', lastResult: null });
    await said('asked 0');
    // The same answer turns the state in the run phase, so the checks would have been seen.
    await reached('up');
  });

  it('runs mcp without a migration, over http whatever the transport it inherits', async () => {
    const mcp = `console.log('transport ' + process.env.MCP_TRANSPORT);\n${listenOn('HEALTH_PORT')}`;
    const { ended, stdout, signal, said, reached } = await start({ mcp }, { role: 'mcp', env: { MCP_TRANSPORT: 'stdio' } });

    await reached('up');
    // The service can answer a check before it has printed, and the signal ends it at once.
    await said('listening');
    signal('SIGTERM');
    await ended;

    expect(stdout.text).toBe('mcp ran\ntransport http\nlistening\n');
  });

  it('leaves the transport alone for serve', async () => {
    const serve = 'console.log(\'transport \' + process.env.MCP_TRANSPORT);';
    const { ended, stdout } = await start({ serve }, { env: { MCP_TRANSPORT: 'stdio' } });

    await ended;

    expect(stdout.text).toContain('transport stdio\n');
  });
});

describe('a start that cannot be made', { timeout: TEST_TIMEOUT_MS }, () => {
  it('starts no child when the monitor port is taken', async () => {
    const server = createServer().listen(0);
    await once(server, 'listening');
    cleanups.push(() => new Promise((resolve) => {
      server.close(resolve);
    }));
    const { port } = server.address() as AddressInfo;

    const { ended, stdout, stderr, signals } = await start({}, { env: { MONITOR_PORT: String(port) } });

    await expect(ended).rejects.toThrow(new SettingsError(`MONITOR_PORT ${port} is already in use`));
    expect(stdout.text + stderr.text).toBe('');
    expect(signals.eventNames()).toEqual([]);
  });

  it('refuses a role it does not know', async () => {
    const { ended, stdout } = await start({}, { role: 'worker' });

    await expect(ended).rejects.toThrow(SettingsError);
    expect(stdout.text).toBe('');
  });
});

describe('a child that ends unasked', { timeout: TEST_TIMEOUT_MS }, () => {
  it('gives one crash record and its own code', async () => {
    const identity = { INSTANCE_ID: 'app-1', DEPLOY_ID: 'deploy-1', SERVICE_VERSION: '1.2.3' };
    const serve = `
      for (let line = 1; line <= 60; line += 1) console.error('err ' + line);
      process.exit(3);
    `;
    const before = Date.now();
    const { ended, stderr, signals, monitorPort } = await start({ serve }, { env: identity });

    expect(await ended).toBe(3);

    expect(records(stderr.text)).toEqual([{
      level: 50,
      time: expect.any(Number),
      domain: 'Monitor',
      msg: '`bun run serve` ended with code 3',
      role: 'serve',
      instance: 'app-1',
      deploy: 'deploy-1',
      version: '1.2.3',
      phase: 'run',
      exitCode: 3,
      signal: null,
      uptimeMs: expect.any(Number),
      stderr: expect.any(Array),
    }]);
    const [record] = records(stderr.text);
    expect(record?.time).toBeGreaterThanOrEqual(before);
    expect(record?.time).toBeLessThanOrEqual(Date.now());
    expect(record?.stderr).toHaveLength(50);
    expect(record?.stderr).toContain('err 60');
    // The record is the last thing written, and nothing of the monitor stays behind.
    expect(stderr.text.trimEnd().split('\n')
      .at(-1)).toMatch(/^\{"level":50,/);
    expect(signals.eventNames()).toEqual([]);
    await expect(fetch(`http://localhost:${monitorPort}/health`)).rejects.toThrow();
  });

  it('gives a record for code 0 too, with null for an identity that is not set', async () => {
    const { ended, stderr } = await start({});

    expect(await ended).toBe(0);
    expect(records(stderr.text)).toEqual([expect.objectContaining({
      instance: null, deploy: null, version: null, phase: 'run', exitCode: 0, signal: null,
    })]);
  });

  it('gives the signal that ended it, and code 1', async () => {
    const { ended, stderr } = await start({ serve: 'process.kill(process.pid, \'SIGKILL\');' });

    expect(await ended).toBe(1);
    expect(records(stderr.text)).toEqual([expect.objectContaining({
      msg: '`bun run serve` was ended by SIGKILL', phase: 'run', exitCode: null, signal: 'SIGKILL',
    })]);
  });

  it('counts the uptime from the start of that child', async () => {
    const before = performance.now();
    const { ended, stderr } = await start({ migrate: 'setTimeout(() => {}, 600);' });

    await ended;

    const uptimeMs = records(stderr.text)[0]?.uptimeMs;
    expect(uptimeMs).toBeGreaterThan(0);
    expect(uptimeMs).toBeLessThan(performance.now() - before - 600);
  });

  it('never serves after a failing migration', async () => {
    const migrate = 'console.error(\'no such table\'); process.exit(4);';
    const { ended, stdout, stderr } = await start({ migrate });

    expect(await ended).toBe(4);
    expect(stdout.text).toBe('migrate ran\n');
    const found = records(stderr.text);
    expect(found).toEqual([expect.objectContaining({
      msg: '`bun run db:migrate` ended with code 4', phase: 'migrate', exitCode: 4, signal: null,
    })]);
    expect(found[0]?.stderr).toContain('no such table');
  });
});

describe('a bun that cannot be started', { timeout: TEST_TIMEOUT_MS }, () => {
  it.each([
    { role: 'serve', script: 'db:migrate', phase: 'migrate' },
    { role: 'mcp', script: 'mcp', phase: 'run' },
  ])('is a crash of $role in phase $phase', async ({ role, script, phase }) => {
    const { ended, stdout, stderr } = await start({}, { role, env: { PATH: await createApp({}) } });

    expect(await ended).toBe(1);
    expect(stdout.text).toBe('');
    expect(records(stderr.text)).toEqual([expect.objectContaining({
      // The reason after it is the runtime's own, and Bun words it in another way than Node.
      msg: expect.stringMatching(new RegExp(`^\`bun run ${script}\` could not be started: .*bun`)),
      phase,
      exitCode: null,
      signal: null,
      stderr: [],
    })]);
  });

  it('is a crash too when the system refuses it at once, as for a folder that is a file', async () => {
    const folder = join(await createApp({}), 'package.json');
    const { ended, stderr } = await start({}, { folder });

    expect(await ended).toBe(1);
    expect(records(stderr.text)).toEqual([expect.objectContaining({
      msg: expect.stringMatching(/^`bun run db:migrate` could not be started: .*ENOTDIR/),
      phase: 'migrate',
      exitCode: null,
      signal: null,
    })]);
  });
});

describe('a stop', { timeout: TEST_TIMEOUT_MS }, () => {
  it.each(['SIGTERM', 'SIGINT'] as const)('passes %s to the service and ends with its code', async (name) => {
    const { ended, stdout, stderr, signal, said, reached } = await start({ serve: endOnSignal(1) + listenOn('PORT') });
    await reached('up');

    signal(name);
    await said(`got ${name}`);
    await reached('stopping');

    expect(await ended).toBe(1);
    expect(stdout.text).toMatch(/drained\n$/);
    expect(records(stderr.text)).toEqual([]);
  });

  it.each([0, 5])('passes to a migration, which no serve follows when it ends with %d', async (code) => {
    const migrate = `${endOnSignal(code)}\nconsole.log('migrating');`;
    const { ended, stdout, stderr, signal, said } = await start({ migrate });
    await said('migrating');

    signal('SIGTERM');

    expect(await ended).toBe(code);
    expect(stdout.text).toBe('migrate ran\nmigrating\ngot SIGTERM\ndrained\n');
    expect(records(stderr.text)).toEqual([]);
  });

  it('ends with code 1 and no record when the signal itself ended the service', async () => {
    const { ended, stderr, signal, reached } = await start({ serve: listenOn('PORT') });
    await reached('up');

    signal('SIGTERM');

    expect(await ended).toBe(1);
    expect(records(stderr.text)).toEqual([]);
  });

  it.each([
    { second: 'SIGTERM', heard: 'got SIGTERM\ndrained\n' },
    { second: 'SIGINT', heard: 'got SIGTERM\ngot SIGINT\ndrained\n' },
  ] as const)('lets the service drain through a second signal, $second', async ({ second, heard }) => {
    const { ended, stdout, stderr, signal, said } = await start({ serve: `${endOnSignal(6)}\nconsole.log('serving');` });
    await said('serving');

    signal('SIGTERM');
    await said('got SIGTERM');
    signal(second);

    expect(await ended).toBe(6);
    expect(stdout.text).toBe(`migrate ran\nserve ran\nserving\n${heard}`);
    expect(records(stderr.text)).toEqual([]);
  });

  it('starts no child when it comes before the first one', async () => {
    const { ended, stdout, stderr, signal } = await start({});

    signal('SIGTERM');

    expect(await ended).toBe(0);
    expect(stdout.text + stderr.text).toBe('');
  });
});

describe('a child that leaves a process behind', { timeout: TEST_TIMEOUT_MS }, () => {
  /** Leaves a process that holds both streams for 30 seconds, then runs `then`. */
  const leaveBehind = (then: string): string => `
    import { spawn } from 'node:child_process';
    const left = spawn('sleep', ['30'], { stdio: ['ignore', 'inherit', 'inherit'], detached: true });
    console.log('left ' + left.pid + ' at ' + Date.now());
    ${then}
  `;

  /** The process left behind and when, ended with the test. */
  function readLeft(text: string): { readonly pid: number; readonly at: number } {
    const [, pid, at] = /left (\d+) at (\d+)/.exec(text) ?? [];
    const left = { pid: Number(pid), at: Number(at) };
    cleanups.push(() => process.kill(left.pid, 'SIGKILL'));
    return left;
  }

  it('ends within a second of it, with its record and its last lines', async () => {
    const mcp = leaveBehind('console.error(\'last words\'); process.exit(3);');
    const startedAt = Date.now();
    const { ended, stdout, stderr } = await start({ mcp }, { role: 'mcp' });

    expect(await ended).toBe(3);
    const endedAt = Date.now();

    const { pid, at } = readLeft(stdout.text);
    expect(endedAt - at).toBeLessThan(1000);
    // Signal 0 throws when the process is gone, and with it what held the streams open.
    expect(process.kill(pid, 0)).toBe(true);
    const found = records(stderr.text);
    expect(found).toHaveLength(1);
    expect(found[0]?.stderr).toContain('last words');
    // The uptime stops with the child, and leaves out the 500 ms its output was waited for.
    expect(found[0]?.uptimeMs).toBeLessThan(endedAt - startedAt - 400);
  });

  it('is recorded when the stop comes after the child has ended', async () => {
    const { ended, stdout, stderr, signal, said } = await start({ serve: leaveBehind('process.exit(3);') });
    await said('left ');
    // `bun run` says this as its last words, so the child ends about now and its streams stay open.
    await until(() => expect(stderr.text).toContain('exited with code 3'));
    await sleep(100);

    signal('SIGTERM');

    expect(await ended).toBe(3);
    readLeft(stdout.text);
    expect(records(stderr.text)).toHaveLength(1);
  });

  it('starts no serve when the stop comes while the output of a migration is still open', async () => {
    const { ended, stdout, stderr, signal, said } = await start({ migrate: leaveBehind('process.exit(0);') });
    await said('left ');
    await sleep(100);

    signal('SIGTERM');

    expect(await ended).toBe(0);
    readLeft(stdout.text);
    expect(stdout.text).not.toContain('serve ran');
    expect(records(stderr.text)).toEqual([]);
  });
});

describe('under bun', { timeout: TEST_TIMEOUT_MS }, () => {
  /** Runs a whole supervisor in a process of its own, where the signals are real. */
  async function run(code: AppCode) {
    const { env } = await createEnv();
    const script = `
      import { supervise } from ${JSON.stringify(new URL('../monitor/supervisor.ts', import.meta.url).href)};
      const { env, stdout, stderr } = process;
      process.exitCode = await supervise('serve', { folder: ${JSON.stringify(await createApp(code))}, env, stdout, stderr });
    `;
    const monitor = spawn('bun', ['-e', script], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    cleanups.push(() => monitor.kill('SIGKILL'));
    const output = { stdout: '', stderr: '' };
    monitor.stdout.setEncoding('utf8').on('data', (text: string) => {
      output.stdout += text;
    });
    monitor.stderr.setEncoding('utf8').on('data', (text: string) => {
      output.stderr += text;
    });
    return { monitor, output, closed: once(monitor, 'close') };
  }

  it('drains the service through two real SIGTERMs and ends with its code', async () => {
    const { monitor, output, closed } = await run({ serve: `${endOnSignal(7)}\nconsole.log('serving');` });
    await until(() => expect(output.stdout).toContain('serving'));

    monitor.kill('SIGTERM');
    await until(() => expect(output.stdout).toContain('got SIGTERM'));
    monitor.kill('SIGTERM');

    expect(await closed).toEqual([7, null]);
    expect(output.stdout).toBe('migrate ran\nserve ran\nserving\ngot SIGTERM\ndrained\n');
    expect(records(output.stderr)).toEqual([]);
  });

  it('ends by itself after a crash, with one record', async () => {
    const { output, closed } = await run({ serve: 'throw new TypeError(\'boom\');' });

    expect(await closed).toEqual([1, null]);
    const found = records(output.stderr);
    expect(found).toEqual([expect.objectContaining({ phase: 'run', exitCode: 1, signal: null })]);
    expect((found[0]?.stderr as string[]).join('\n')).toContain('TypeError: boom');
  });
});
