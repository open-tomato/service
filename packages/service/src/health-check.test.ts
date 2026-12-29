import type { Logger } from './logger.js';
import type { Dependency, DependencyStatus } from './types.js';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createDependency } from './dependency.js';
import { createHealthCheck, DEFAULT_CHECK_CACHE_MS, DEFAULT_CHECK_TIMEOUT_MS } from './health-check.js';
import { createHttpClient } from './http-client.js';

/** One line the recording logger saw. */
interface LogLine {
  readonly level: string;
  readonly fields: Record<string, unknown>;
  readonly msg: string | undefined;
}

/** A logger that keeps every line it is given, for asserting on. */
function recordingLogger(): { logger: Logger; lines: LogLine[] } {
  const lines: LogLine[] = [];
  const at = (level: string) => (fields: object | string, msg?: string): void => {
    lines.push(typeof fields === 'string'
      ? { level, fields: {}, msg: fields }
      : { level, fields: fields as Record<string, unknown>, msg });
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

/** Options for {@link fake}. */
interface FakeOptions {
  readonly status?: DependencyStatus;
  readonly required?: boolean;
  readonly check?: (signal: AbortSignal) => Promise<void>;
  readonly start?: () => Promise<void>;
}

/** A dependency whose status a test sets directly. */
type Fake = Dependency & { status: DependencyStatus };

function fake(name: string, options: FakeOptions = {}): Fake {
  return {
    name,
    status: options.status ?? 'running',
    start: options.start ?? (async () => undefined),
    stop: async () => undefined,
    ...(options.check !== undefined && { check: options.check }),
    ...(options.required !== undefined && { required: options.required }),
  };
}

/** A check that never settles on its own, and records the signal it got. */
function hanging(): { check: (signal: AbortSignal) => Promise<void>; signals: AbortSignal[] } {
  const signals: AbortSignal[] = [];
  return {
    signals,
    check: (signal) => {
      signals.push(signal);
      return new Promise<void>(() => undefined);
    },
  };
}

/** Promise hops drained by {@link flush}: more than any chain in the runner takes. */
const MICROTASK_HOPS = 50;

/**
 * Lets pending promise callbacks run. The timers are fake, so no macrotask
 * can serve; Bun's test runner, unlike vitest, has no
 * `advanceTimersByTimeAsync`, so this works under both.
 */
async function flush(): Promise<void> {
  for (let hop = 0; hop < MICROTASK_HOPS; hop += 1) await Promise.resolve();
}

/** Advances the fake clock by `ms`, then lets the promises it settled run on. */
async function advance(ms: number): Promise<void> {
  vi.advanceTimersByTime(ms);
  await flush();
}

/** Whether `promise` has settled, after the pending microtasks run. */
async function isSettled(promise: Promise<unknown>): Promise<boolean> {
  let settled = false;
  void promise.then(() => { settled = true; }, () => { settled = true; });
  await flush();
  return settled;
}

const FAULT = Object.assign(new Error('fault'), { code: 'ECONNREFUSED' });

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('createHealthCheck — the entries it answers', () => {
  it('answers each entry in order, with required filled in by kind', async () => {
    const { logger } = recordingLogger();
    const runner = createHealthCheck([
      { kind: 'dependency', target: fake('db') },
      { kind: 'dependency', target: fake('cache', { required: false }) },
      { kind: 'client', target: fake('inventory', { status: 'degraded' }) },
      { kind: 'client', target: fake('auth', { required: true }) },
    ], { logger });

    await expect(runner.run()).resolves.toEqual([
      { name: 'db', status: 'running', required: true },
      { name: 'cache', status: 'running', required: false },
      { name: 'inventory', status: 'degraded', required: false },
      { name: 'auth', status: 'running', required: true },
    ]);
  });

  it('answers an empty list with no entries', async () => {
    await expect(createHealthCheck([]).run()).resolves.toEqual([]);
  });
});

describe('createHealthCheck — verdicts and their log lines', () => {
  it('reads a running dependency whose check rejects as error, and leaves its own status alone', async () => {
    const { logger, lines } = recordingLogger();
    const db = createDependency({ name: 'db', check: () => Promise.reject(FAULT) });
    await db.start();
    const runner = createHealthCheck([{ kind: 'dependency', target: db }], { logger, cacheMs: 0 });

    const entries = await runner.run();

    expect(entries).toEqual([{ name: 'db', status: 'error', required: true }]);
    expect(db.status).toBe('running');
    expect(lines).toEqual([{ level: 'warn', fields: { dependency: 'db', err: FAULT }, msg: 'dependency check failed' }]);
  });

  it('logs one line per change of the mark, not one per failing run', async () => {
    const { logger, lines } = recordingLogger();
    let healthy = false;
    const db = fake('db', { check: () => (healthy
      ? Promise.resolve()
      : Promise.reject(FAULT)) });
    const runner = createHealthCheck([{ kind: 'dependency', target: db }], { logger, cacheMs: 0 });

    await runner.run();
    await runner.run();
    healthy = true;
    const recovered = await runner.run();
    await runner.run();

    expect(recovered).toEqual([{ name: 'db', status: 'running', required: true }]);
    expect(lines.map((line) => [line.level, line.msg, line.fields.dependency])).toEqual([
      ['warn', 'dependency check failed', 'db'],
      ['info', 'dependency check recovered', 'db'],
    ]);
  });

  it('counts a check that throws synchronously as failed', async () => {
    const { logger, lines } = recordingLogger();
    const db = fake('db', { check: () => { throw FAULT; } });

    const entries = await createHealthCheck([{ kind: 'dependency', target: db }], { logger }).run();

    expect(entries[0]?.status).toBe('error');
    expect(lines[0]?.fields.err).toBe(FAULT);
  });

  it('passes a passing check through with no log line', async () => {
    const { logger, lines } = recordingLogger();
    const db = fake('db', { check: () => Promise.resolve() });

    const entries = await createHealthCheck([{ kind: 'dependency', target: db }], { logger }).run();

    expect(entries[0]?.status).toBe('running');
    expect(lines).toEqual([]);
  });
});

describe('createHealthCheck — the timeout', () => {
  it('counts a check that outlasts its timeout as failed, aborts its signal, and answers at the timeout', async () => {
    const { logger, lines } = recordingLogger();
    const { check, signals } = hanging();
    const runner = createHealthCheck([{ kind: 'dependency', target: fake('db', { check }) }], { logger, timeoutMs: 50 });

    const run = runner.run();
    await advance(49);
    expect(await isSettled(run)).toBe(false);
    expect(signals[0]?.aborted).toBe(false);
    await advance(1);

    await expect(run).resolves.toEqual([{ name: 'db', status: 'error', required: true }]);
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[0]?.reason).toBe(lines[0]?.fields.err);
    expect(String(lines[0]?.fields.err)).toContain('timed out after 50 ms');
  });

  it('runs the checks in parallel, so two hanging checks take one timeout', async () => {
    const { logger } = recordingLogger();
    const first = hanging();
    const second = hanging();
    const runner = createHealthCheck([
      { kind: 'dependency', target: fake('db', { check: first.check }) },
      { kind: 'dependency', target: fake('cache', { check: second.check }) },
    ], { logger, timeoutMs: 50 });

    const run = runner.run();
    await advance(0);
    expect(first.signals).toHaveLength(1);
    expect(second.signals).toHaveLength(1);
    await advance(50);

    expect(await isSettled(run)).toBe(true);
    expect((await run).map((entry) => entry.status)).toEqual(['error', 'error']);
  });

  it('times a check out after 2 000 ms by default', async () => {
    expect(DEFAULT_CHECK_TIMEOUT_MS).toBe(2_000);
    const { logger } = recordingLogger();
    const { check } = hanging();
    const run = createHealthCheck([{ kind: 'dependency', target: fake('db', { check }) }], { logger }).run();

    await advance(1_999);
    expect(await isSettled(run)).toBe(false);
    await advance(1);

    expect(await isSettled(run)).toBe(true);
  });

  it('leaves no timer behind once a check settles', async () => {
    const { logger } = recordingLogger();
    await createHealthCheck([{ kind: 'dependency', target: fake('db', { check: () => Promise.resolve() }) }], { logger }).run();

    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('createHealthCheck — sharing runs', () => {
  it('shares one run in flight among concurrent calls', async () => {
    const { logger } = recordingLogger();
    const check = vi.fn(() => Promise.resolve());
    const runner = createHealthCheck([{ kind: 'dependency', target: fake('db', { check }) }], { logger, cacheMs: 0 });

    const first = runner.run();
    const second = runner.run();

    expect(second).toBe(first);
    await Promise.all([first, second]);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('reuses the last verdicts within cacheMs, and runs again once it passes', async () => {
    const { logger } = recordingLogger();
    const check = vi.fn(() => Promise.reject(FAULT));
    const runner = createHealthCheck([{ kind: 'dependency', target: fake('db', { check }) }], { logger, cacheMs: 100 });

    await runner.run();
    await advance(99);
    const cached = await runner.run();
    expect(check).toHaveBeenCalledTimes(1);
    expect(cached[0]?.status).toBe('error');

    await advance(1);
    await runner.run();
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('caches for 5 000 ms by default', async () => {
    expect(DEFAULT_CHECK_CACHE_MS).toBe(5_000);
    const { logger } = recordingLogger();
    const check = vi.fn(() => Promise.resolve());
    const runner = createHealthCheck([{ kind: 'dependency', target: fake('db', { check }) }], { logger });

    await runner.run();
    await advance(4_999);
    await runner.run();
    expect(check).toHaveBeenCalledTimes(1);
    await advance(1);
    await runner.run();
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('reads each entry\'s own status live on a cached call', async () => {
    const { logger } = recordingLogger();
    const db = fake('db', { check: () => Promise.resolve() });
    const runner = createHealthCheck([{ kind: 'dependency', target: db }], { logger });

    await runner.run();
    db.status = 'stopped';

    await expect(runner.run()).resolves.toEqual([{ name: 'db', status: 'stopped', required: true }]);
  });
});

describe('createHealthCheck — which entries are checked', () => {
  it.each<DependencyStatus>(['starting', 'paused', 'stopping', 'stopped', 'degraded'])(
    'skips a dependency that is %s, and answers its own status',
    async (status) => {
      const { logger } = recordingLogger();
      const check = vi.fn(() => Promise.reject(FAULT));

      const entries = await createHealthCheck([{ kind: 'dependency', target: fake('db', { status, check }) }], { logger }).run();

      expect(check).not.toHaveBeenCalled();
      expect(entries[0]?.status).toBe(status);
    },
  );

  it.each<DependencyStatus>(['running', 'degraded', 'error', 'paused', 'starting', 'stopping'])(
    'checks a client that is %s',
    async (status) => {
      const { logger } = recordingLogger();
      const check = vi.fn(() => Promise.reject(FAULT));

      const entries = await createHealthCheck([{ kind: 'client', target: fake('auth', { status, check }) }], { logger }).run();

      expect(check).toHaveBeenCalledTimes(1);
      expect(entries[0]?.status).toBe('error');
    },
  );

  it('skips a stopped client', async () => {
    const { logger } = recordingLogger();
    const check = vi.fn(() => Promise.reject(FAULT));

    const entries = await createHealthCheck([{ kind: 'client', target: fake('auth', { status: 'stopped', check }) }], { logger }).run();

    expect(check).not.toHaveBeenCalled();
    expect(entries[0]?.status).toBe('stopped');
  });

  it('holds a failing client at error through its half-open breaker, then lets the breaker speak once the check passes', async () => {
    const { logger } = recordingLogger();
    let peerUp = false;
    const peer = { call: (): Promise<string> => (peerUp
      ? Promise.resolve('ok')
      : Promise.reject(FAULT)) };
    const auth = createHttpClient(peer, {
      name: 'auth',
      required: true,
      retry: { attempts: 1 },
      circuitBreaker: { threshold: 1, timeout: 100 },
      check: () => (peerUp
        ? Promise.resolve()
        : Promise.reject(FAULT)),
    });
    const runner = createHealthCheck([{ kind: 'client', target: auth }], { logger, cacheMs: 0 });
    await expect(auth.call()).rejects.toBe(FAULT);
    expect(auth.status).toBe('error');

    expect((await runner.run())[0]?.status).toBe('error');
    await advance(100);
    expect(auth.status).toBe('degraded');
    expect((await runner.run())[0]?.status).toBe('error');

    peerUp = true;
    expect((await runner.run())[0]?.status).toBe('degraded');
    await auth.call();
    expect((await runner.run())[0]).toEqual({ name: 'auth', status: 'running', required: true });
  });

  it('reads a marked dependency by its own status once it leaves running, and as error again on its return', async () => {
    const { logger } = recordingLogger();
    const db = fake('db', { check: () => Promise.reject(FAULT) });
    const runner = createHealthCheck([{ kind: 'dependency', target: db }], { logger });
    await runner.run();

    db.status = 'paused';
    expect((await runner.run())[0]?.status).toBe('paused');
    db.status = 'running';
    expect((await runner.run())[0]?.status).toBe('error');
  });

  it('answers an entry with no check by its own status', async () => {
    const { logger } = recordingLogger();

    const entries = await createHealthCheck([{ kind: 'client', target: fake('auth', { status: 'error' }) }], { logger }).run();

    expect(entries[0]?.status).toBe('error');
  });
});

describe('createHealthCheck — the start retry', () => {
  it('retries the start of a dependency in error once per window, and never revives it by a passing check', async () => {
    const { logger, lines } = recordingLogger();
    let databaseUp = false;
    const check = vi.fn(() => Promise.resolve());
    const onStart = vi.fn(() => (databaseUp
      ? Promise.resolve()
      : Promise.reject(FAULT)));
    const db = createDependency({ name: 'db', onStart, check });
    await expect(db.start()).rejects.toBe(FAULT);
    const runner = createHealthCheck([{ kind: 'dependency', target: db }], { logger, cacheMs: 100 });

    expect((await runner.run())[0]?.status).toBe('error');
    expect(onStart).toHaveBeenCalledTimes(2);
    expect(check).not.toHaveBeenCalled();

    await advance(50);
    await runner.run();
    expect(onStart).toHaveBeenCalledTimes(2);

    databaseUp = true;
    await advance(50);
    const entries = await runner.run();
    expect(onStart).toHaveBeenCalledTimes(3);
    expect(check).toHaveBeenCalledTimes(1);
    expect(entries).toEqual([{ name: 'db', status: 'running', required: true }]);
    expect(lines.map((line) => [line.level, line.msg])).toEqual([
      ['debug', 'dependency restart by health check failed'],
      ['info', 'dependency restarted by health check'],
    ]);
  });

  it('checks a restarted dependency in the same run, and keeps it at error when the check fails', async () => {
    const { logger } = recordingLogger();
    const db = fake('db', { status: 'error', check: () => Promise.reject(FAULT) });
    const start = vi.fn(async () => { db.status = 'running'; });
    db.start = start;

    const entries = await createHealthCheck([{ kind: 'dependency', target: db }], { logger }).run();

    expect(start).toHaveBeenCalledTimes(1);
    expect(entries[0]?.status).toBe('error');
    expect(db.status).toBe('running');
  });

  it('gives a hanging restart the same timeout, does not start it again, and reads it as error until it settles', async () => {
    const { logger } = recordingLogger();
    const db = fake('db', { status: 'error' });
    let finish!: () => void;
    const start = vi.fn(() => {
      db.status = 'starting';
      return new Promise<void>((resolve) => {
        finish = () => {
          db.status = 'running';
          resolve();
        };
      });
    });
    db.start = start;
    const runner = createHealthCheck([{ kind: 'dependency', target: db }], { logger, timeoutMs: 50, cacheMs: 0 });

    const run = runner.run();
    await advance(50);
    expect(await isSettled(run)).toBe(true);
    expect((await run)[0]?.status).toBe('error');
    expect((await runner.run())[0]?.status).toBe('error');
    expect(db.status).toBe('starting');
    expect(start).toHaveBeenCalledTimes(1);

    finish();
    await flush();
    expect((await runner.run())[0]?.status).toBe('running');
  });

  it('reads a hanging restart as error on a cached call too', async () => {
    const { logger } = recordingLogger();
    const db = fake('db', { status: 'error' });
    db.start = () => {
      db.status = 'starting';
      return new Promise<void>(() => undefined);
    };
    const runner = createHealthCheck([{ kind: 'dependency', target: db }], { logger, timeoutMs: 50, cacheMs: 1_000 });
    const run = runner.run();
    await advance(50);
    await run;

    expect((await runner.run())[0]?.status).toBe('error');
  });

  it('forgets a restart that failed late, so a later planned start reads starting', async () => {
    const { logger } = recordingLogger();
    const db = fake('db', { status: 'error' });
    let fail!: () => void;
    db.start = () => {
      db.status = 'starting';
      return new Promise<void>((_resolve, reject) => {
        fail = () => {
          db.status = 'error';
          reject(FAULT);
        };
      });
    };
    const runner = createHealthCheck([{ kind: 'dependency', target: db }], { logger, timeoutMs: 50, cacheMs: 0 });
    const run = runner.run();
    await advance(50);
    await run;
    fail();
    await flush();

    db.status = 'starting';

    expect((await runner.run())[0]?.status).toBe('starting');
  });

  it('forgets a hung restart once it sees the dependency running, so a later planned start reads starting', async () => {
    const { logger } = recordingLogger();
    const db = fake('db', { status: 'error' });
    db.start = () => {
      db.status = 'starting';
      return new Promise<void>(() => undefined);
    };
    const runner = createHealthCheck([{ kind: 'dependency', target: db }], { logger, timeoutMs: 50, cacheMs: 0 });
    const run = runner.run();
    await advance(50);
    expect((await run)[0]?.status).toBe('error');

    db.status = 'running';
    expect((await runner.run())[0]?.status).toBe('running');
    db.status = 'starting';

    expect((await runner.run())[0]?.status).toBe('starting');
  });

  it('reads a start the runner did not retry by its own status', async () => {
    const { logger } = recordingLogger();

    const entries = await createHealthCheck([{ kind: 'dependency', target: fake('db', { status: 'starting' }) }], { logger }).run();

    expect(entries[0]?.status).toBe('starting');
  });

  it('never restarts a client in error', async () => {
    const { logger } = recordingLogger();
    const start = vi.fn(async () => undefined);

    await createHealthCheck([{ kind: 'client', target: fake('auth', { status: 'error', start }) }], { logger }).run();

    expect(start).not.toHaveBeenCalled();
  });
});

describe('createHealthCheck — options', () => {
  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])('refuses a timeoutMs of %s', (timeoutMs) => {
    expect(() => createHealthCheck([], { timeoutMs })).toThrow(new TypeError('createHealthCheck: timeoutMs must be a finite number above 0'));
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])('refuses a cacheMs of %s', (cacheMs) => {
    expect(() => createHealthCheck([], { cacheMs })).toThrow(new TypeError('createHealthCheck: cacheMs must be a finite number, 0 or more'));
  });

  it('refuses entries that are not an array', () => {
    // @ts-expect-error -- a JavaScript caller can pass a record
    expect(() => createHealthCheck({ db: fake('db') })).toThrow(new TypeError('createHealthCheck: entries must be an array'));
  });

  it('accepts a cacheMs of 0, running on every call', async () => {
    const { logger } = recordingLogger();
    const check = vi.fn(() => Promise.resolve());
    const runner = createHealthCheck([{ kind: 'dependency', target: fake('db', { check }) }], { logger, cacheMs: 0 });

    await runner.run();
    await runner.run();

    expect(check).toHaveBeenCalledTimes(2);
  });
});
