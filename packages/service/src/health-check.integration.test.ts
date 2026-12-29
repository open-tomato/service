import type { Logger } from './logger.js';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { restartDependency } from './control.js';
import { createDependency } from './dependency.js';
import { createHttpClient } from './http-client.js';
import { createConsoleLogger, scoped } from './logger.js';
import { createRuntime } from './runtime.js';

/** Milliseconds the fake breakers stay open before they go half-open. */
const BREAKER_TIMEOUT_MS = 1_000;

/** The cache window the runtimes under test use unless a test says otherwise. */
const CACHE_MS = 100;

/** The margin the spec allows a poll over its check timeout. */
const TIMEOUT_MARGIN_MS = 250;

/** A fault the way a driver reports it: a code, and a message no log may carry. */
function driverFault(code: string): Error {
  return Object.assign(new Error(`secret detail behind ${code}`), { code });
}

/** One line the recording logger saw. */
interface LogLine {
  readonly level: string;
  readonly msg: string | undefined;
  readonly fields: Record<string, unknown>;
}

/** A logger that keeps every line it is given, for asserting on. */
function recordingLogger(): { logger: Logger; lines: LogLine[] } {
  const lines: LogLine[] = [];
  const at = (level: string) => (fields: object | string, msg?: string): void => {
    lines.push(typeof fields === 'string'
      ? { level, msg: fields, fields: {} }
      : { level, msg, fields: fields as Record<string, unknown> });
  };
  const logger: Logger = {
    trace: at('trace'),
    debug: at('debug'),
    info: at('info'),
    warn: at('warn'),
    error: at('error'),
    fatal: at('fatal'),
    child: () => logger,
  };
  return { logger, lines };
}

/** The lines among `lines` that carry `msg`. */
function linesSaying(lines: readonly LogLine[], msg: string): LogLine[] {
  return lines.filter((line) => line.msg === msg);
}

/** Promise hops drained by {@link flush}: more than any chain in the runtime takes. */
const MICROTASK_HOPS = 50;

/** Lets pending promise callbacks run; Bun's runner has no `advanceTimersByTimeAsync`. */
async function flush(): Promise<void> {
  for (let hop = 0; hop < MICROTASK_HOPS; hop += 1) await Promise.resolve();
}

/** Advances the fake clock by `ms`, then lets the promises it settled run on. */
async function advance(ms: number): Promise<void> {
  vi.advanceTimersByTime(ms);
  await flush();
}

/** A promise with its resolve function, for holding a hook open. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

/** A database whose connection a test cuts and restores, and whose calls it counts. */
function database(): {
  link: { down: boolean };
  starts: { count: number };
  checks: { count: number };
  db: ReturnType<typeof createDependency>;
} {
  const link = { down: false };
  const starts = { count: 0 };
  const checks = { count: 0 };
  const db = createDependency({
    name: 'db',
    onStart() {
      starts.count += 1;
      if (link.down) throw driverFault('ECONNREFUSED');
    },
    onPause() {
      throw driverFault('EPAUSE');
    },
    check() {
      checks.count += 1;
      return link.down
        ? Promise.reject(driverFault('ECONNRESET'))
        : Promise.resolve();
    },
  });
  return { link, starts, checks, db };
}

/** What a peer's SDK is: one call, which a test makes fail or succeed. */
interface PeerSdk {
  lookup(): Promise<string>;
}

/** A peer client behind a real breaker, with a call and a check a test steers. */
function peerClient(options: { required?: boolean }): {
  peer: { up: boolean; calls: number; checks: number };
  client: ReturnType<typeof createHttpClient<PeerSdk>>;
} {
  const peer = { up: true, calls: 0, checks: 0 };
  const sdk: PeerSdk = {
    async lookup() {
      peer.calls += 1;
      if (!peer.up) throw driverFault('ECONNREFUSED');
      return 'found';
    },
  };
  const client = createHttpClient(sdk, {
    name: 'auth',
    retry: { attempts: 1 },
    circuitBreaker: { threshold: 1, timeout: BREAKER_TIMEOUT_MS },
    check() {
      peer.checks += 1;
      return peer.up
        ? Promise.resolve()
        : Promise.reject(driverFault('ECONNREFUSED'));
    },
    ...(options.required !== undefined && { required: options.required }),
  });
  return { peer, client };
}

const silent = createConsoleLogger('test', { level: 'silent' });

describe('health check — a dependency that dies under a running service', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reads error and not ready while the check rejects, and recovers with one line per change', async () => {
    const { link, checks, db } = database();
    const { logger, lines } = recordingLogger();
    const runtime = createRuntime({ serviceId: 'orders', logger, dependencies: { db }, health: { checkCacheMs: CACHE_MS } });
    await runtime.ensureStarted();
    await expect(runtime.checkHealth()).resolves.toEqual({ status: 'ok', ready: true, dependencies: { db: 'running' } });
    expect(checks.count).toBe(1);

    link.down = true;
    await advance(CACHE_MS);
    await expect(runtime.checkHealth()).resolves.toEqual({ status: 'error', ready: false, dependencies: { db: 'error' } });
    await advance(CACHE_MS);
    await expect(runtime.checkHealth()).resolves.toMatchObject({ status: 'error', ready: false });
    expect(checks.count).toBe(3);
    expect(db.status).toBe('running');
    expect(runtime.health()).toEqual({ status: 'ok', ready: true, dependencies: { db: 'running' } });
    const failures = linesSaying(lines, 'dependency check failed');
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ level: 'warn', fields: { dependency: 'db' } });
    expect((failures[0]!.fields.err as { code?: string }).code).toBe('ECONNRESET');

    link.down = false;
    await advance(CACHE_MS);
    await expect(runtime.checkHealth()).resolves.toEqual({ status: 'ok', ready: true, dependencies: { db: 'running' } });
    await advance(CACHE_MS);
    await expect(runtime.checkHealth()).resolves.toMatchObject({ ready: true });
    expect(checks.count).toBe(5);
    expect(linesSaying(lines, 'dependency check recovered')).toEqual([
      { level: 'info', msg: 'dependency check recovered', fields: { dependency: 'db' } },
    ]);
    expect(linesSaying(lines, 'dependency check failed')).toHaveLength(1);
  });

  it('leaves a monitor reading health() blind to the failing check', async () => {
    const { link, checks, db } = database();
    const runtime = createRuntime({ serviceId: 'orders', logger: silent, dependencies: { db }, health: { checkCacheMs: CACHE_MS } });
    await runtime.ensureStarted();
    link.down = true;

    await expect(runtime.checkHealth()).resolves.toMatchObject({ ready: false });

    expect(checks.count).toBe(1);
    expect(runtime.health()).toEqual({ status: 'ok', ready: true, dependencies: { db: 'running' } });
  });
});

describe('health check — a start that failed', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('is retried once per window by the poll, never revived by a passing check, and starts the runtime once the database is back', async () => {
    const { link, starts, checks, db } = database();
    const runtime = createRuntime({ serviceId: 'orders', logger: silent, dependencies: { db }, health: { checkCacheMs: 1_000 } });
    link.down = true;
    await expect(runtime.ensureStarted()).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    expect(runtime.state).toBe('idle');
    expect(starts.count).toBe(1);

    await expect(runtime.checkHealth()).resolves.toEqual({ status: 'error', ready: false, dependencies: { db: 'error' } });
    expect(starts.count).toBe(2);
    await advance(999);
    await expect(runtime.checkHealth()).resolves.toMatchObject({ ready: false });
    await expect(runtime.checkHealth()).resolves.toMatchObject({ ready: false });
    expect(starts.count).toBe(2);

    // The database answers again, but only a start brings the dependency back.
    link.down = false;
    expect(db.status).toBe('error');
    await advance(1);
    await expect(runtime.checkHealth()).resolves.toEqual({ status: 'ok', ready: true, dependencies: { db: 'running' } });
    expect(starts.count).toBe(3);
    expect(runtime.state).toBe('running');
    expect(checks.count).toBe(1);
  });

  it('keeps a running runtime\'s errored dependency in error until a start works, retrying the start once per window', async () => {
    const { link, starts, checks, db } = database();
    const runtime = createRuntime({ serviceId: 'orders', logger: silent, dependencies: { db }, health: { checkCacheMs: 1_000 } });
    await runtime.ensureStarted();
    await expect(db.pause?.()).rejects.toMatchObject({ code: 'EPAUSE' });
    expect(db.status).toBe('error');
    link.down = true;

    await expect(runtime.checkHealth()).resolves.toEqual({ status: 'error', ready: false, dependencies: { db: 'error' } });
    await advance(999);
    await expect(runtime.checkHealth()).resolves.toMatchObject({ ready: false });
    expect(starts.count).toBe(2);
    expect(checks.count).toBe(0);

    link.down = false;
    await advance(1);
    await expect(runtime.checkHealth()).resolves.toEqual({ status: 'ok', ready: true, dependencies: { db: 'running' } });
    expect(starts.count).toBe(3);
    expect(checks.count).toBe(1);
  });

  it('brings a control restart that failed while the database was down back on the first poll after it returns', async () => {
    const { link, starts, db } = database();
    const runtime = createRuntime({ serviceId: 'orders', logger: silent, dependencies: { db }, health: { checkCacheMs: CACHE_MS } });
    await runtime.ensureStarted();
    link.down = true;

    const restart = await restartDependency(runtime, 'db');

    expect(restart.status).toBe(500);
    expect(db.status).toBe('error');
    expect(runtime.state).toBe('running');
    await expect(runtime.checkHealth()).resolves.toEqual({ status: 'error', ready: false, dependencies: { db: 'error' } });

    link.down = false;
    await advance(CACHE_MS);
    await expect(runtime.checkHealth()).resolves.toEqual({ status: 'ok', ready: true, dependencies: { db: 'running' } });
    expect(starts.count).toBe(4);
    expect(db.status).toBe('running');
  });

  it('stays not ready while the retry of a failed control restart hangs, and turns ready once it starts', async () => {
    const gate = deferred();
    const starts: (() => Promise<void>)[] = [
      () => Promise.resolve(),
      () => Promise.reject(driverFault('ECONNREFUSED')),
      () => gate.promise,
    ];
    const db = createDependency({ name: 'db', onStart: () => starts.shift()!() });
    const runtime = createRuntime({
      serviceId: 'orders',
      logger: silent,
      dependencies: { db },
      health: { checkCacheMs: CACHE_MS, checkTimeoutMs: 50 },
    });
    await runtime.ensureStarted();
    expect((await restartDependency(runtime, 'db')).status).toBe(500);
    const notReady = { status: 'error', ready: false, dependencies: { db: 'error' } };

    const poll = runtime.checkHealth();
    await advance(50);
    await expect(poll).resolves.toEqual(notReady);
    await advance(CACHE_MS);
    await expect(runtime.checkHealth()).resolves.toEqual(notReady);
    expect(db.status).toBe('starting');
    expect(starts).toHaveLength(0);

    gate.resolve();
    await flush();
    await expect(runtime.checkHealth()).resolves.toEqual({ status: 'ok', ready: true, dependencies: { db: 'running' } });
  });

  it('stays ready through a slow planned restart', async () => {
    const gate = deferred();
    const starts: (() => Promise<void>)[] = [() => Promise.resolve(), () => gate.promise];
    const db = createDependency({ name: 'db', onStart: () => starts.shift()!() });
    const runtime = createRuntime({ serviceId: 'orders', logger: silent, dependencies: { db } });
    await runtime.ensureStarted();

    const restart = restartDependency(runtime, 'db');
    await flush();

    await expect(runtime.checkHealth()).resolves.toEqual({ status: 'degraded', ready: true, dependencies: { db: 'starting' } });
    gate.resolve();
    expect((await restart).status).toBe(200);
  });
});

describe('health check — timing and sharing', () => {
  it('aborts a hanging check within the timeout plus a small margin, and counts it as failed', async () => {
    const timeoutMs = 40;
    const signals: AbortSignal[] = [];
    const db = createDependency({
      name: 'db',
      check(signal) {
        signals.push(signal);
        return new Promise<void>(() => undefined);
      },
    });
    const runtime = createRuntime({ serviceId: 'orders', logger: silent, dependencies: { db }, health: { checkTimeoutMs: timeoutMs } });
    await runtime.ensureStarted();

    const began = performance.now();
    const report = await runtime.checkHealth();
    const elapsed = performance.now() - began;

    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(true);
    expect(report).toEqual({ status: 'error', ready: false, dependencies: { db: 'error' } });
    expect(elapsed).toBeGreaterThanOrEqual(timeoutMs - 5);
    expect(elapsed).toBeLessThan(timeoutMs + TIMEOUT_MARGIN_MS);
    expect(db.status).toBe('running');
  });

  describe('with a fake clock', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('runs each check once for concurrent polls within the cache window', async () => {
      const gate = deferred();
      const dbChecks = vi.fn(() => gate.promise);
      const cacheChecks = vi.fn(() => Promise.resolve());
      const runtime = createRuntime({
        serviceId: 'orders',
        logger: silent,
        dependencies: {
          db: createDependency({ name: 'db', check: dbChecks }),
          cache: createDependency({ name: 'cache', check: cacheChecks }),
        },
        health: { checkCacheMs: 1_000 },
      });
      await runtime.ensureStarted();

      const polls = Array.from({ length: 5 }, () => runtime.checkHealth());
      await flush();
      expect(dbChecks).toHaveBeenCalledTimes(1);
      gate.resolve();
      const reports = await Promise.all(polls);

      expect(reports).toHaveLength(5);
      for (const report of reports) expect(report).toEqual(reports[0]);
      expect(reports[0]).toEqual({ status: 'ok', ready: true, dependencies: { db: 'running', cache: 'running' } });
      await advance(999);
      await runtime.checkHealth();
      expect(dbChecks).toHaveBeenCalledTimes(1);
      expect(cacheChecks).toHaveBeenCalledTimes(1);

      await advance(1);
      await runtime.checkHealth();
      expect(dbChecks).toHaveBeenCalledTimes(2);
      expect(cacheChecks).toHaveBeenCalledTimes(2);
    });
  });
});

describe('health check — a lazy, failing-to-start and stopping runtime', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('is ready before its first start, without starting anything or running a check', async () => {
    const { starts, checks, db } = database();
    const runtime = createRuntime({ serviceId: 'orders', logger: silent, dependencies: { db } });

    await expect(runtime.checkHealth()).resolves.toEqual({ status: 'degraded', ready: true, dependencies: { db: 'stopped' } });

    expect(starts.count).toBe(0);
    expect(checks.count).toBe(0);
    expect(runtime.state).toBe('idle');
  });

  it('is not ready while stopping, and after it stopped, with no check run', async () => {
    const { checks, db } = database();
    const stopGate = deferred();
    const slow = createDependency({ name: 'slow', onStop: () => stopGate.promise });
    const runtime = createRuntime({ serviceId: 'orders', logger: silent, dependencies: { db, slow } });
    await runtime.ensureStarted();
    await runtime.checkHealth();
    expect(checks.count).toBe(1);
    await advance(5_000);

    const stopping = runtime.stop();
    await flush();
    expect(runtime.state).toBe('stopping');
    await expect(runtime.checkHealth()).resolves.toMatchObject({ ready: false });
    stopGate.resolve();
    await stopping;
    await expect(runtime.checkHealth()).resolves.toMatchObject({ ready: false });

    expect(checks.count).toBe(1);
  });

  it('is not ready after a failed start, and a poll once the database is back starts the runtime and turns ready true', async () => {
    const { link, starts, db } = database();
    const runtime = createRuntime({ serviceId: 'orders', logger: silent, dependencies: { db }, health: { checkCacheMs: CACHE_MS } });
    link.down = true;
    await expect(runtime.ensureStarted()).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    expect(runtime.health()).toMatchObject({ ready: false });

    link.down = false;
    await advance(CACHE_MS);
    const report = await runtime.checkHealth();

    expect(report).toEqual({ status: 'ok', ready: true, dependencies: { db: 'running' } });
    expect(runtime.state).toBe('running');
    expect(starts.count).toBe(2);
  });
});

describe('health check — a client behind a breaker', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('leaves ready true with an open breaker and required unset, and reads it error', async () => {
    const { peer, client } = peerClient({});
    const runtime = createRuntime({ serviceId: 'orders', logger: silent, clients: { auth: client }, health: { checkCacheMs: CACHE_MS } });
    await runtime.ensureStarted();
    peer.up = false;
    await expect(client.lookup()).rejects.toMatchObject({ code: 'ECONNREFUSED' });

    const report = await runtime.checkHealth();

    expect(peer.calls).toBe(1);
    expect(client.status).toBe('error');
    expect(report).toEqual({ status: 'error', ready: true, dependencies: { auth: 'error' } });
  });

  it('turns ready false with an open breaker and required set', async () => {
    const { peer, client } = peerClient({ required: true });
    const runtime = createRuntime({ serviceId: 'orders', logger: silent, clients: { auth: client }, health: { checkCacheMs: CACHE_MS } });
    await runtime.ensureStarted();
    peer.up = false;
    await expect(client.lookup()).rejects.toMatchObject({ code: 'ECONNREFUSED' });

    const report = await runtime.checkHealth();

    expect(client.status).toBe('error');
    expect(report).toEqual({ status: 'error', ready: false, dependencies: { auth: 'error' } });
  });

  it('holds a required client not ready through half-open until its check passes, with no flapping', async () => {
    const { logger, lines } = recordingLogger();
    const { peer, client } = peerClient({ required: true });
    const runtime = createRuntime({ serviceId: 'orders', logger, clients: { auth: client }, health: { checkCacheMs: CACHE_MS } });
    await runtime.ensureStarted();
    peer.up = false;
    await expect(client.lookup()).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    const readies: boolean[] = [];

    readies.push((await runtime.checkHealth()).ready);
    await advance(BREAKER_TIMEOUT_MS);
    expect(client.status).toBe('degraded');
    // Half-open: the breaker reads degraded, yet the failing check still marks it.
    for (let poll = 0; poll < 3; poll += 1) {
      const report = await runtime.checkHealth();
      readies.push(report.ready);
      expect(report.dependencies).toEqual({ auth: 'error' });
      await advance(CACHE_MS);
    }
    expect(readies).toEqual([false, false, false, false]);
    expect(peer.checks).toBeGreaterThanOrEqual(3);
    expect(linesSaying(lines, 'dependency check failed')).toHaveLength(1);

    // The peer returns: its check passes, and the half-open breaker lets calls through.
    peer.up = true;
    const recovered = await runtime.checkHealth();
    expect(recovered).toEqual({ status: 'degraded', ready: true, dependencies: { auth: 'degraded' } });
    expect(linesSaying(lines, 'dependency check recovered')).toHaveLength(1);

    await expect(client.lookup()).resolves.toBe('found');
    expect(client.status).toBe('running');
    await advance(CACHE_MS);
    await expect(runtime.checkHealth()).resolves.toEqual({ status: 'ok', ready: true, dependencies: { auth: 'running' } });
    expect(linesSaying(lines, 'dependency check failed')).toHaveLength(1);
  });
});

describe('health check — a client over an SDK with its own check, logging through a filtered scope', () => {
  it('reads the client as checkless, never calls the SDK check, and keeps the inner logger level', async () => {
    const sdkCheck = vi.fn(() => Promise.reject(driverFault('ECONNREFUSED')));
    const client = createHttpClient({ check: sdkCheck }, { name: 'auth' });
    const { logger, lines } = recordingLogger();
    // The recording logger's child is itself, so it is the inner logger the scope wraps.
    const inner = Object.assign(logger, { level: 'debug' });
    const filtered = scoped(inner, 'health', { filter: { rules: [{ path: 'err', action: 'remove' }] } });
    const runtime = createRuntime({ serviceId: 'orders', logger: filtered, dependencies: { auth: client } });
    await runtime.ensureStarted();

    const report = await runtime.checkHealth();

    expect(client.check).toBeUndefined();
    expect(report).toEqual({ status: 'ok', ready: true, dependencies: { auth: 'running' } });
    expect(sdkCheck).toHaveBeenCalledTimes(0);
    expect(linesSaying(lines, 'dependency check failed')).toEqual([]);
    expect(filtered).not.toBe(inner);
    expect((filtered as { level?: unknown }).level).toBe(inner.level);
  });
});
