// End-to-end run of examples/next-hello: `bun run serve` against a real Postgres.
//
// With NEXT_HELLO_E2E other than `1` the file prints SKIPPED_NOTICE and passes.
// With it set, the example must already be built (`bun run build`) and migrated
// (`bun run db:migrate`). The run reads:
//
//   DATABASE_URL              the Postgres the example runs on
//   NEXT_HELLO_PG_CONTAINER   the Docker container that Postgres runs in, stopped and started mid-run,
//                             so it needs a fixed host port and no `--rm`
//
// Every wait has a named timeout; none sleeps on a fixed delay to wait for readiness.
import type { Subprocess } from 'bun';

import { readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

/** What the file prints, and passes on, when the run is not asked for. */
const SKIPPED_NOTICE = 'next-hello e2e: skipped (NEXT_HELLO_E2E unset)';

/** The only value of NEXT_HELLO_E2E that runs the end-to-end test. */
const ENABLED_VALUE = '1';

/** The notice to print when the run is not asked for; `undefined` when it is. */
function skipNotice(env: Readonly<Record<string, string | undefined>>): string | undefined {
  return env['NEXT_HELLO_E2E'] === ENABLED_VALUE
    ? undefined
    : SKIPPED_NOTICE;
}

const EXAMPLE_DIR = join(import.meta.dir, '..', 'examples', 'next-hello');
const LOOPBACK = '127.0.0.1';
const SEEDED_GREETING = { id: 1, message: 'Hello, world!' };
const STUB_QUOTE = { text: 'A stub quote.', author: 'The stub' };

/** Milliseconds `next start` gets to print its ready line. */
const READY_TIMEOUT_MS = 60_000;
/** Milliseconds one HTTP request to the app gets, the slow quote included. */
const REQUEST_TIMEOUT_MS = 30_000;
/** Milliseconds the process gets to exit after SIGTERM. */
const EXIT_TIMEOUT_MS = 30_000;
/** Milliseconds the stub gets to see the slow quote request arrive. */
const STUB_REQUEST_TIMEOUT_MS = 15_000;
/** Milliseconds an app gets to turn ready after its database is back: several of the core's retry windows. */
const READY_AGAIN_TIMEOUT_MS = 30_000;
/** Milliseconds between two polls of the ready route. */
const READY_POLL_MS = 500;
/** Milliseconds `docker start` or `docker stop` gets. */
const DOCKER_TIMEOUT_MS = 60_000;
/** How long the stub holds the slow quote's answer, so SIGTERM lands while it is in flight. */
const SLOW_QUOTE_MS = 1_500;
/** The budget of one test of the run: every wait inside it is shorter than this. */
const TEST_TIMEOUT_MS = READY_TIMEOUT_MS + REQUEST_TIMEOUT_MS + EXIT_TIMEOUT_MS;

/** The exit code of a process that Next's SIGTERM handler ended: 128 + 15. */
const SIGTERM_EXIT_CODE = 143;
/** Next prints this once the server listens, which can be before `register()` has settled. */
const READY_LINE = /Ready in/;

/** A promise that rejects with `what` once `ms` pass; `clear` stops it. */
function deadline(what: string, ms: number): { readonly expired: Promise<never>; readonly clear: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms: ${what}`)), ms);
  });
  return { expired, clear: () => clearTimeout(timer) };
}

/** Resolves with `work`, or rejects with a timeout error naming `what`. */
async function within<T>(what: string, ms: number, work: Promise<T>): Promise<T> {
  const limit = deadline(what, ms);
  try {
    return await Promise.race([work, limit.expired]);
  } finally {
    limit.clear();
  }
}

/** The stdout lines of one app process, with waiters for a line to appear. */
class LineLog {
  readonly lines: string[] = [];
  private readonly waiters: Array<{ readonly pattern: RegExp; readonly resolve: (line: string) => void }> = [];

  /** Reads `stream` to its end, line by line. */
  async consume(stream: ReadableStream<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder();
    let pending = '';
    for await (const chunk of stream) {
      pending += decoder.decode(chunk, { stream: true });
      const parts = pending.split('\n');
      pending = parts.pop() ?? '';
      parts.forEach((line) => this.push(line));
    }
    if (pending !== '') this.push(pending);
  }

  private push(line: string): void {
    this.lines.push(line);
    for (const waiter of [...this.waiters]) {
      if (!waiter.pattern.test(line)) continue;
      this.waiters.splice(this.waiters.indexOf(waiter), 1);
      waiter.resolve(line);
    }
  }

  /** Resolves with the first line, already read or still to come, that matches `pattern`. */
  waitFor(pattern: RegExp, what: string, ms: number): Promise<string> {
    const seen = this.lines.find((line) => pattern.test(line));
    if (seen !== undefined) return Promise.resolve(seen);
    return within(what, ms, new Promise<string>((resolve) => {
      this.waiters.push({ pattern, resolve });
    }));
  }
}

/** One running `bun run serve`. */
interface App {
  readonly proc: Subprocess<'ignore', 'pipe', 'inherit'>;
  readonly log: LineLog;
  readonly url: string;
}

/** The quotes stub: answers `/quotes/random`, and tells when a request reaches it. */
interface QuotesStub {
  readonly url: string;
  readonly arrived: Promise<void>;
  setDelay(ms: number): void;
  setStatus(status: number): void;
  stop(): void;
}

/** Serves the quotes stub on a free port. */
function startQuotesStub(): QuotesStub {
  let delayMs = 0;
  let status = 200;
  let notifyArrived: () => void = () => undefined;
  const arrived = new Promise<void>((resolve) => {
    notifyArrived = resolve;
  });
  const server = Bun.serve({
    hostname: LOOPBACK,
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== '/quotes/random') return new Response('not found', { status: 404 });
      if (delayMs > 0) {
        notifyArrived();
        await Bun.sleep(delayMs); // the upstream's latency, not a wait for readiness
      }
      return Response.json(STUB_QUOTE, { status });
    },
  });
  return {
    url: `http://${LOOPBACK}:${server.port}`,
    arrived,
    setDelay: (ms) => {
      delayMs = ms;
    },
    setStatus: (next) => {
      status = next;
    },
    stop: () => {
      void server.stop(true);
    },
  };
}

/** A port nothing listens on: the OS hands one out, and it is released at once. */
function freePort(): number {
  const probe = Bun.serve({ hostname: LOOPBACK, port: 0, fetch: () => new Response('') });
  const { port } = probe;
  void probe.stop(true);
  if (port === undefined) throw new Error('the OS gave no free port');
  return port;
}

/** Starts `bun run serve` in the example, with stdout on a pipe, and waits for its ready line. */
async function startApp(env: Readonly<Record<string, string>>): Promise<App> {
  const port = freePort();
  const proc = Bun.spawn(['bun', 'run', 'serve'], {
    cwd: EXAMPLE_DIR,
    env: { ...process.env, NODE_ENV: 'production', ...env, PORT: String(port) },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'inherit',
  });
  const log = new LineLog();
  void log.consume(proc.stdout);
  const app: App = { proc, log, url: `http://${LOOPBACK}:${port}` };
  try {
    await Promise.race([
      log.waitFor(READY_LINE, 'next start printing its ready line', READY_TIMEOUT_MS),
      proc.exited.then((code) => {
        throw new Error(`next start exited ${code} before it was ready`);
      }),
    ]);
  } catch (error) {
    proc.kill('SIGKILL');
    throw error;
  }
  return app;
}

/** Asks the app for `path`; the answer's status and parsed JSON body. */
async function getJson(app: App, path: string): Promise<{ readonly status: number; readonly body: unknown }> {
  const response = await fetch(`${app.url}${path}`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  return { status: response.status, body: await response.json() };
}

/** Sends SIGTERM and resolves with the exit code, or rejects after {@link EXIT_TIMEOUT_MS}. */
function terminate(app: App): Promise<number> {
  app.proc.kill('SIGTERM');
  return within('the app exiting after SIGTERM', EXIT_TIMEOUT_MS, app.proc.exited);
}

/** The API paths the example's route files answer: `app/api/docs/[asset]/route.ts` is `/api/docs/{asset}`. */
function routePaths(): string[] {
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return walk(full);
    return entry.name === 'route.ts'
      ? [relative(join(EXAMPLE_DIR, 'app'), full)]
      : [];
  });
  return walk(join(EXAMPLE_DIR, 'app', 'api')).map((file) => {
    const directory = ['api', ...file.split(sep).slice(1, -1)].join('/');
    return `/${directory}`.replace(/\[(\w+)\]/g, '{$1}');
  });
}

/** What the run needs from env; throws naming the missing key. */
function requireEnv(key: string): string {
  const value = process.env[key];
  if (value === undefined || value === '') throw new Error(`${key} is required when NEXT_HELLO_E2E=1`);
  return value;
}

/** Polls `/health/ready` as a load balancer does until its report reads `ok`; the last answer. */
async function pollUntilOk(app: App): Promise<{ readonly status: number; readonly body: unknown }> {
  const until = Date.now() + READY_AGAIN_TIMEOUT_MS;
  for (;;) {
    const answer = await getJson(app, '/health/ready');
    if (isRecord(answer.body) && answer.body['status'] === 'ok') return answer;
    if (Date.now() > until) throw new Error(`/health/ready still ${JSON.stringify(answer)} after ${READY_AGAIN_TIMEOUT_MS} ms`);
    await Bun.sleep(READY_POLL_MS);
  }
}

/** Starts or stops the Postgres container and waits for docker to return. */
async function setContainer(action: 'start' | 'stop', container: string): Promise<void> {
  const docker = Bun.spawn(['docker', action, container], { stdin: 'ignore', stdout: 'ignore', stderr: 'inherit' });
  const code = await within(`docker ${action} ${container}`, DOCKER_TIMEOUT_MS, docker.exited);
  if (code !== 0) throw new Error(`docker ${action} ${container} exited ${code}`);
}

/** Whether `value` is a plain object, so a field can be read from it. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const notice = skipNotice(process.env);
if (notice !== undefined) {
  // The skipped line is this test's whole output when it is not asked for.
   
  console.log(notice);
}

describe('the skipped branch', () => {
  test('names the unset variable when NEXT_HELLO_E2E is absent', () => {
    expect(skipNotice({})).toBe(SKIPPED_NOTICE);
  });

  test.each(['', '0', 'true', 'yes', ' 1', '11'])('skips when NEXT_HELLO_E2E is %j', (value) => {
    expect(skipNotice({ NEXT_HELLO_E2E: value })).toBe(SKIPPED_NOTICE);
  });

  test('runs when NEXT_HELLO_E2E is exactly 1', () => {
    expect(skipNotice({ NEXT_HELLO_E2E: '1' })).toBeUndefined();
  });
});

describe.skipIf(notice !== undefined)('next-hello end to end', () => {
  const apps: App[] = [];
  let stub: QuotesStub;
  let first: App;

  beforeAll(() => {
    stub = startQuotesStub();
  });

  afterAll(async () => {
    stub.stop();
    for (const app of apps) {
      if (app.proc.exitCode === null) app.proc.kill('SIGKILL');
    }
    await Promise.all(apps.map((app) => app.proc.exited));
  });

  const baseEnv = (): Record<string, string> => ({ DATABASE_URL: requireEnv('DATABASE_URL'), QUOTES_URL: stub.url });

  test('starts and answers health 200', async () => {
    first = await startApp({ ...baseEnv(), START_MODE: 'eager' });
    apps.push(first);

    const { status, body } = await getJson(first, '/health');

    expect(status).toBe(200);
    expect(body).toMatchObject({ status: 'ok' });
  }, TEST_TIMEOUT_MS);

  test('answers ready and live 200 once started', async () => {
    const ready = await getJson(first, '/health/ready');
    const live = await getJson(first, '/health/live');

    expect(ready.status).toBe(200);
    expect(ready.body).toMatchObject({ status: 'ok', ready: true, dependencies: { postgres: 'running' } });
    expect(live).toEqual({ status: 200, body: { live: true } });
  }, TEST_TIMEOUT_MS);

  test('answers the seeded row at /api/greetings', async () => {
    const { status, body } = await getJson(first, '/api/greetings');

    expect(status).toBe(200);
    expect(body).toEqual({ success: true, data: [SEEDED_GREETING] });
  }, TEST_TIMEOUT_MS);

  test('lists every operation in /api/openapi.json', async () => {
    const { status, body } = await getJson(first, '/api/openapi.json');

    expect(status).toBe(200);
    expect(isRecord(body) && isRecord(body['paths'])).toBe(true);
    const documented = Object.keys((body as { paths: Record<string, unknown> }).paths);
    const expected = routePaths();
    expect(expected.length).toBeGreaterThan(0);
    expect(documented).toEqual(expect.arrayContaining(expected));
  }, TEST_TIMEOUT_MS);

  // The client was made in instrumentation.ts's copy of the modules; only a built app loads two.
  test('answers 502 at /api/quotes when the quotes API fails, started eager', async () => {
    stub.setStatus(500);
    try {
      const { status, body } = await getJson(first, '/api/quotes');

      expect(status).toBe(502);
      expect(body).toEqual({ success: false, error: { name: 'Error', message: 'Bad gateway' } });
    } finally {
      stub.setStatus(200);
    }
  }, TEST_TIMEOUT_MS);

  test('finishes a delayed /api/quotes request across SIGTERM and exits 143', async () => {
    stub.setDelay(SLOW_QUOTE_MS);
    const inFlight = fetch(`${first.url}/api/quotes`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    await within('the quotes stub receiving the slow request', STUB_REQUEST_TIMEOUT_MS, stub.arrived);

    const exitCode = terminate(first);
    const response = await inFlight;

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, data: STUB_QUOTE });
    expect(await exitCode).toBe(SIGTERM_EXIT_CODE);
  }, TEST_TIMEOUT_MS);

  test('turns unready when Postgres stops after the start, and stays live', async () => {
    const running = await startApp({ ...baseEnv(), START_MODE: 'eager' });
    apps.push(running);
    // `next start` prints its ready line before register() has settled; the first answer waits for it.
    // `/health` runs no check, so the ready route below cannot answer from a cached one.
    expect((await getJson(running, '/health')).body).toMatchObject({ status: 'ok' });
    await setContainer('stop', requireEnv('NEXT_HELLO_PG_CONTAINER'));

    const ready = await getJson(running, '/health/ready');
    const live = await getJson(running, '/health/live');
    const health = await getJson(running, '/health');

    expect(ready.status).toBe(503);
    expect(ready.body).toMatchObject({ ready: false, dependencies: { postgres: 'error' } });
    expect(live).toEqual({ status: 200, body: { live: true } });
    expect(health.status).toBe(200);
    await running.log.waitFor(/postgres check failed: /, 'the failed check reaching the log', REQUEST_TIMEOUT_MS);
    await terminate(running);
  }, TEST_TIMEOUT_MS);

  test('answers the failure envelope and health 503 with Postgres stopped, started lazy', async () => {
    await setContainer('stop', requireEnv('NEXT_HELLO_PG_CONTAINER'));
    const lazy = await startApp({ ...baseEnv(), START_MODE: 'lazy' });
    apps.push(lazy);

    const greetings = await fetch(`${lazy.url}/api/greetings`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    const health = await getJson(lazy, '/health');
    const ready = await getJson(lazy, '/health/ready');

    expect(greetings.status).toBe(500);
    const envelope: unknown = await greetings.json();
    expect(envelope).toMatchObject({ success: false, error: { name: expect.any(String), message: expect.any(String) } });
    expect(JSON.stringify(envelope)).not.toContain(requireEnv('DATABASE_URL'));
    expect(health.status).toBe(503);
    expect(ready.status).toBe(503);
    await terminate(lazy);
  }, TEST_TIMEOUT_MS);

  test('comes up unready with Postgres stopped, started eager, and turns ready once it is back', async () => {
    await setContainer('stop', requireEnv('NEXT_HELLO_PG_CONTAINER'));
    const eager = await startApp({ ...baseEnv(), START_MODE: 'eager' });
    apps.push(eager);

    const live = await getJson(eager, '/health/live');
    const down = await getJson(eager, '/health/ready');
    await setContainer('start', requireEnv('NEXT_HELLO_PG_CONTAINER'));
    const back = await pollUntilOk(eager);

    expect(live).toEqual({ status: 200, body: { live: true } });
    expect(down.status).toBe(503);
    expect(back.status).toBe(200);
    expect(back.body).toMatchObject({ ready: true, dependencies: { postgres: 'running' } });
    await terminate(eager);
  }, TEST_TIMEOUT_MS);

  test('writes every app log line as JSON with the breadcrumb fields', () => {
    const appLines = apps.flatMap((app) => app.log.lines).filter((line) => line.startsWith('{'));

    expect(appLines.length).toBeGreaterThan(0);
    for (const line of appLines) {
      const record: unknown = JSON.parse(line);
      expect(record).toMatchObject({ domain: expect.any(String), scope: expect.any(String) });
    }
  });
});
