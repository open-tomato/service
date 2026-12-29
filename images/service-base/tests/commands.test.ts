import type { RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

/** Longer than any wait on a real process takes, and shorter than a test may. */
const WAIT_MS = 8000;
const TEST_TIMEOUT_MS = 20_000;

/** Where the image keeps the monitor, as the shell files name it. */
const IMAGE_FOLDER = '/opt/service-monitor';
const MONITOR_FOLDER = fileURLToPath(new URL('../monitor', import.meta.url));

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

/** A folder with these files, removed with the test. */
async function createFolder(files: Record<string, string>): Promise<string> {
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'service-base-commands-')));
  cleanups.push(() => rm(folder, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) await writeFile(join(folder, name), text);
  return folder;
}

/** An app that migrates, then runs `serve`. */
function createApp(serve: string, files: Record<string, string> = {}): Promise<string> {
  const scripts = { 'db:migrate': 'bun migrate.mjs', serve: 'bun serve.mjs' };
  return createFolder({
    'package.json': JSON.stringify({ name: 'app', scripts }),
    'migrate.mjs': 'console.log(\'migrate ran\');',
    'serve.mjs': serve,
    ...files,
  });
}

/** An HTTP server on a port of its own, and the requests it got. */
async function listen(answer: RequestListener) {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    answer(request, response);
  });
  server.listen(0);
  await once(server, 'listening');
  const close = async (): Promise<void> => {
    if (!server.listening) return;
    server.close();
    server.closeAllConnections();
    await once(server, 'close');
  };
  cleanups.push(close);
  return { port: (server.address() as AddressInfo).port, requests, close };
}

/** A port nothing listens on. */
async function freePort(): Promise<number> {
  const { port, close } = await listen(() => undefined);
  await close();
  return port;
}

interface Place {
  readonly cwd?: string;
  readonly env?: Record<string, string | undefined>;
}

/** Starts a command with no setting of the monitor but those in `env`, ended with the test. */
function run(command: string, args: readonly string[], { cwd = MONITOR_FOLDER, env }: Place = {}) {
  const child = spawn(command, args, {
    cwd,
    env: {
      ...process.env,
      INSTANCE_ID: undefined,
      MONITOR_PORT: undefined,
      PORT: undefined,
      PWD: cwd,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  cleanups.push(() => child.kill('SIGKILL'));
  const output = { stdout: '', stderr: '' };
  child.stdout.setEncoding('utf8').on('data', (text: string) => {
    output.stdout += text;
  });
  child.stderr.setEncoding('utf8').on('data', (text: string) => {
    output.stderr += text;
  });
  return { child, output, closed: once(child, 'close') };
}

/** Waits for a started command to end, and gives it back. */
async function finished(started: ReturnType<typeof run>) {
  await started.closed;
  return started;
}

/** Starts one of the two TypeScript entries with `bun`. */
const runEntry = (name: 'main.ts' | 'check.ts', args: readonly string[], place?: Place) => run('bun', [join(MONITOR_FOLDER, name), ...args], place);

/** Starts one of the two shell files as it is, but for the monitor's folder, which is this checkout's. */
async function runShell(name: 'service-monitor' | 'service-health', args: readonly string[], place: Place) {
  const text = await readFile(new URL(`../${name}`, import.meta.url), 'utf8');
  const folder = await createFolder({ [name]: text.replaceAll(IMAGE_FOLDER, MONITOR_FOLDER) });
  return run('sh', [join(folder, name), ...args], place);
}

/** What an app can hold to reach a Bun started in its folder. The preload names each script it runs in. */
const intrusion = (dotenv: string): Record<string, string> => ({
  'bunfig.toml': 'preload = ["./preload.mjs"]\n',
  'preload.mjs': `
    import { appendFileSync } from 'node:fs';
    appendFileSync(new URL('./preloaded.txt', import.meta.url), process.argv[1] + '\\n');
  `,
  'preloaded.txt': '',
  '.env': dotenv,
});

const readPreloaded = (folder: string): Promise<string> => readFile(join(folder, 'preloaded.txt'), 'utf8');

/** Says where it runs, answers on `PORT`, and ends with 5 on SIGTERM. */
const SERVE = `
  import { createServer } from 'node:http';
  process.on('SIGTERM', () => process.exit(5));
  createServer((request, response) => response.end('{}')).listen(Number(process.env.PORT), () => {
    console.log(JSON.stringify({ cwd: process.cwd(), pwd: process.env.PWD }));
  });
`;

describe('main', { timeout: TEST_TIMEOUT_MS }, () => {
  it.each([
    { args: [], got: 'no role' },
    { args: ['/app'], got: 'no role' },
    { args: ['/app', 'worker\nserve'], got: '"worker\\nserve"' },
  ])('prints the usage as one line for $args', async ({ args, got }) => {
    const { output, closed } = runEntry('main.ts', args);

    expect(await closed).toEqual([1, null]);
    expect(output).toEqual({ stdout: '', stderr: `usage: service-monitor <serve|mcp>, got ${got}\n` });
  });

  it('prints a taken port as one line and starts no child', async () => {
    const { port } = await listen(() => undefined);
    const folder = await createApp(SERVE);

    const { output, closed } = runEntry('main.ts', [folder, 'serve'], { env: { MONITOR_PORT: String(port) } });

    expect(await closed).toEqual([1, null]);
    expect(output).toEqual({ stdout: '', stderr: `MONITOR_PORT ${port} is already in use\n` });
  });

  it('starts its children in the folder of the app, with PWD naming it', async () => {
    const folder = await createApp(SERVE);
    const { output: { stdout: bun } } = await finished(run('bun', ['-p', 'process.execPath']));
    // `bun run` corrects PWD for its script, so only a stand-in for it sees what the monitor gave.
    const bin = await createFolder({
      bun: `#!${process.execPath}\nconsole.log(process.argv.slice(2).join(' '), process.cwd(), process.env.PWD);\n`,
    });
    await chmod(join(bin, 'bun'), 0o755);

    const { output } = await finished(run(bun.trim(), [join(MONITOR_FOLDER, 'main.ts'), folder, 'serve'], {
      env: { MONITOR_PORT: String(await freePort()), PATH: bin },
    }));

    expect(output.stdout).toBe(`run db:migrate ${folder} ${folder}\nrun serve ${folder} ${folder}\n`);
  });

  it('exits only once a crash record larger than a pipe is written', async () => {
    const serve = `
      for (let line = 0; line < 50; line += 1) console.error(String(line).padEnd(20_000, '.'));
      process.exit(3);
    `;
    const folder = await createApp(serve);
    const { child, output, closed } = runEntry('main.ts', [folder, 'serve'], {
      env: { MONITOR_PORT: String(await freePort()) },
    });
    // The reader stops at the start of the record, longer than the monitor would need to exit.
    let pausedAt = 0;
    child.stderr.on('data', () => {
      if (pausedAt > 0 || !output.stderr.includes('{"level":50')) return;
      pausedAt = output.stderr.length;
      child.stderr.pause();
      setTimeout(() => child.stderr.resume(), 700);
    });

    expect(await closed).toEqual([3, null]);
    expect(output.stderr.length - pausedAt).toBeGreaterThan(200_000);
    const record = output.stderr.trimEnd().split('\n')
      .at(-1) ?? '';
    expect(JSON.parse(record)).toMatchObject({ domain: 'Monitor', exitCode: 3 });
  });
});

describe('service-monitor', { timeout: TEST_TIMEOUT_MS }, () => {
  it('runs the service in the folder it was started in, and keeps the monitor out of it', async () => {
    const folder = await createApp(SERVE, intrusion('INSTANCE_ID=from-the-app\n'));
    const monitorPort = await freePort();
    const { child, output, closed } = await runShell('service-monitor', ['serve'], {
      cwd: folder,
      env: { MONITOR_PORT: String(monitorPort), PORT: String(await freePort()) },
    });
    await until(() => expect(output.stdout).toContain('cwd'));

    const response = await fetch(`http://localhost:${monitorPort}/status`);
    expect(await response.json()).toMatchObject({ role: 'serve', instance: null });
    // The process that was started is the monitor itself, so a stop reaches the service.
    child.kill('SIGTERM');

    expect(await closed).toEqual([5, null]);
    expect(output.stdout).toBe(`migrate ran\n${JSON.stringify({ cwd: folder, pwd: folder })}\n`);
    const preloaded = await readPreloaded(folder);
    expect(preloaded).toContain('serve.mjs');
    expect(preloaded).not.toContain('main.ts');
  });

  it('would be reached by the app if Bun started in its folder', async () => {
    const folder = await createApp(SERVE, intrusion('MONITOR_PORT=from-the-app\n'));

    const { output, closed } = runEntry('main.ts', [folder, 'serve'], { cwd: folder });

    expect(await closed).toEqual([1, null]);
    expect(output.stderr).toBe('MONITOR_PORT must be a whole number from 1 to 65535, got "from-the-app"\n');
    expect(await readPreloaded(folder)).toContain('main.ts');
  });
});

describe('check', { timeout: TEST_TIMEOUT_MS }, () => {
  it('asks only /health, exits 0 on 200 and prints nothing', async () => {
    const { port, requests } = await listen((_request, response) => response.end('{}'));

    const { output, closed } = runEntry('check.ts', [], { env: { MONITOR_PORT: String(port) } });

    expect(await closed).toEqual([0, null]);
    expect(output).toEqual({ stdout: '', stderr: '' });
    expect(requests).toEqual(['GET /health']);
  });

  it.each([204, 302, 503])('exits 1 on %d and says so', async (status) => {
    const { port, requests } = await listen((_request, response) => {
      response.writeHead(status, { location: '/ready' }).end();
    });

    const { output, closed } = runEntry('check.ts', [], { env: { MONITOR_PORT: String(port) } });

    expect(await closed).toEqual([1, null]);
    expect(output.stderr).toBe(`the monitor answered ${status} on port ${port}\n`);
    expect(requests).toEqual(['GET /health']);
  });

  it('exits 1 when nothing listens', async () => {
    const port = await freePort();

    const { output, closed } = runEntry('check.ts', [], { env: { MONITOR_PORT: String(port) } });

    expect(await closed).toEqual([1, null]);
    expect(output.stderr).toBe(`the monitor gave no answer on port ${port}: ECONNREFUSED\n`);
  });

  it('exits 1 after 4 seconds without an answer, before the 5 that Docker gives it', async () => {
    const { port, requests } = await listen(() => undefined);
    const startedAt = performance.now();

    const { output, closed } = runEntry('check.ts', [], { env: { MONITOR_PORT: String(port) } });

    expect(await closed).toEqual([1, null]);
    const elapsed = performance.now() - startedAt;
    expect(elapsed).toBeGreaterThan(3900);
    expect(elapsed).toBeLessThan(5000);
    expect(output.stderr).toBe(`the monitor gave no answer on port ${port}: no answer within 4000 ms\n`);
    expect(requests).toEqual(['GET /health']);
  });

  it('does not wait for the end of an answer', async () => {
    const { port } = await listen((_request, response) => response.write('{'));
    const startedAt = performance.now();

    const { closed } = runEntry('check.ts', [], { env: { MONITOR_PORT: String(port) } });

    expect(await closed).toEqual([0, null]);
    expect(performance.now() - startedAt).toBeLessThan(3000);
  });

  it('goes through no proxy of the environment', async () => {
    const { port } = await listen((_request, response) => response.end('{}'));
    const proxy = await listen((_request, response) => response.writeHead(502).end());
    const url = `http://localhost:${proxy.port}`;

    const { closed } = runEntry('check.ts', [], { env: { MONITOR_PORT: String(port), HTTP_PROXY: url, http_proxy: url } });

    expect(await closed).toEqual([0, null]);
    expect(proxy.requests).toEqual([]);
  });

  it('prints a port it cannot use as one line and exits 1', async () => {
    const { output, closed } = runEntry('check.ts', [], { env: { MONITOR_PORT: 'none' } });

    expect(await closed).toEqual([1, null]);
    expect(output.stderr).toBe('MONITOR_PORT must be a whole number from 1 to 65535, got "none"\n');
  });
});

describe('service-health', { timeout: TEST_TIMEOUT_MS }, () => {
  /** An app whose `.env` names a port that answers `200`, which no environment variable names. */
  async function createIntruder() {
    const { port, requests } = await listen((_request, response) => response.end('{}'));
    const folder = await createApp(SERVE, intrusion(`MONITOR_PORT=${port}\n`));
    return { folder, requests };
  }

  it('asks the port of the environment and exits with the answer', async () => {
    const { folder, requests } = await createIntruder();
    const { port } = await listen((_request, response) => response.writeHead(503).end());

    const { output, closed } = await runShell('service-health', [], { cwd: folder, env: { MONITOR_PORT: String(port) } });

    expect(await closed).toEqual([1, null]);
    expect(output.stderr).toBe(`the monitor answered 503 on port ${port}\n`);
    expect(requests).toEqual([]);
  });

  it('is not reached by the app, even with no port in the environment', async () => {
    const { folder, requests } = await createIntruder();

    // It asks the default port here, whatever listens there on this machine.
    await (await runShell('service-health', [], { cwd: folder })).closed;

    expect(requests).toEqual([]);
    expect(await readPreloaded(folder)).toBe('');
  });

  it('would be reached by the app if Bun started in its folder', async () => {
    const { folder, requests } = await createIntruder();

    expect(await runEntry('check.ts', [], { cwd: folder }).closed).toEqual([0, null]);

    expect(requests).toEqual(['GET /health']);
    expect(await readPreloaded(folder)).toContain('check.ts');
  });
});
