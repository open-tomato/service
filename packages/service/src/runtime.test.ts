import type { Logger } from './logger.js';
import type { Dependency, DependencyStatus, TypedDependency } from './types.js';

import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';

import { pauseDependency, resetClient, restartDependency } from './control.js';
import { createDependency } from './dependency.js';
import { createHttpClient } from './http-client.js';
import { createConsoleLogger } from './logger.js';
import { createRuntime } from './runtime.js';

const silent = createConsoleLogger('test', { level: 'silent' });

/** A dependency that records its start and stop in `log`. */
function tracked(name: string, log: string[], hooks: { onStart?: () => Promise<void> | void; onStop?: () => Promise<void> | void } = {}): Dependency {
  return createDependency({
    name,
    async onStart() {
      log.push(`start ${name}`);
      await hooks.onStart?.();
    },
    async onStop() {
      log.push(`stop ${name}`);
      await hooks.onStop?.();
    },
  });
}

/** A promise with its resolve function, for holding a hook open. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

describe('createRuntime — start and stop order', () => {
  it('starts dependencies, then clients, in record order', async () => {
    const log: string[] = [];
    const runtime = createRuntime({
      serviceId: 'orders',
      logger: silent,
      dependencies: { db: tracked('db', log), cache: tracked('cache', log) },
      clients: { inventory: tracked('inventory', log) },
    });

    await runtime.ensureStarted();

    expect(log).toEqual(['start db', 'start cache', 'start inventory']);
    expect(runtime.state).toBe('running');
  });

  it('stops in reverse order', async () => {
    const log: string[] = [];
    const runtime = createRuntime({
      serviceId: 'orders',
      logger: silent,
      dependencies: { db: tracked('db', log), cache: tracked('cache', log) },
      clients: { inventory: tracked('inventory', log) },
    });
    await runtime.ensureStarted();
    log.length = 0;

    const result = await runtime.stop();

    expect(log).toEqual(['stop inventory', 'stop cache', 'stop db']);
    expect(result).toEqual({ stopped: ['inventory', 'cache', 'db'], failed: [], timedOut: [] });
    expect(runtime.state).toBe('stopped');
  });
});

describe('createRuntime — typed records', () => {
  it('gives each dependency and client back under its key, with its type', () => {
    const pool = { query: (): string => 'rows' };
    const db = createDependency({ name: 'db', client: pool });
    const inventory = createHttpClient({ stock: async (): Promise<number> => 3 }, { name: 'inventory' });

    const runtime = createRuntime({ serviceId: 'orders', logger: silent, dependencies: { db }, clients: { inventory } });

    expect(runtime.deps.db.client).toBe(pool);
    expect(runtime.clients.inventory).toBe(inventory);
    expectTypeOf(runtime.deps.db).toEqualTypeOf<TypedDependency<{ query: () => string }>>();
    expectTypeOf(runtime.clients.inventory.stock).toEqualTypeOf<() => Promise<number>>();
  });

  it('defaults to empty records', async () => {
    const runtime = createRuntime({ serviceId: 'orders', logger: silent });

    await runtime.ensureStarted();

    expect(runtime.deps).toEqual({});
    expect(runtime.clients).toEqual({});
    expect(runtime.state).toBe('running');
  });
});

describe('createRuntime — ensureStarted', () => {
  it('starts once for 100 concurrent calls', async () => {
    let starts = 0;
    const gate = deferred();
    const db = createDependency({
      name: 'db',
      async onStart() {
        starts++;
        await gate.promise;
      },
    });
    const runtime = createRuntime({ serviceId: 'orders', logger: silent, dependencies: { db } });

    const calls = Array.from({ length: 100 }, () => runtime.ensureStarted());
    expect(runtime.state).toBe('starting');
    gate.resolve();
    await Promise.all(calls);

    expect(starts).toBe(1);
    expect(runtime.state).toBe('running');
  });

  it('does not start again once running', async () => {
    const log: string[] = [];
    const runtime = createRuntime({ serviceId: 'orders', logger: silent, dependencies: { db: tracked('db', log) } });

    await runtime.ensureStarted();
    await runtime.ensureStarted();

    expect(log).toEqual(['start db']);
  });

  it('rolls back the started dependencies, in reverse, when one fails', async () => {
    const log: string[] = [];
    const boom = new Error('cache is down');
    const runtime = createRuntime({
      serviceId: 'orders',
      logger: silent,
      dependencies: {
        db: tracked('db', log),
        queue: tracked('queue', log),
        cache: tracked('cache', log, { onStart: () => { throw boom; } }),
        search: tracked('search', log),
      },
    });

    await expect(runtime.ensureStarted()).rejects.toBe(boom);

    expect(log).toEqual(['start db', 'start queue', 'start cache', 'stop queue', 'stop db']);
    expect(runtime.deps.cache.status).toBe('error');
    expect(runtime.deps.search.status).toBe('stopped');
    expect(runtime.state).toBe('idle');
  });

  it('tries again on the next call after a failed start', async () => {
    let attempts = 0;
    const db = createDependency({
      name: 'db',
      onStart() {
        attempts++;
        if (attempts === 1) throw new Error('not yet');
      },
    });
    const runtime = createRuntime({ serviceId: 'orders', logger: silent, dependencies: { db } });

    await expect(runtime.ensureStarted()).rejects.toThrow('not yet');
    await runtime.ensureStarted();

    expect(attempts).toBe(2);
    expect(runtime.state).toBe('running');
  });

  it('starts again after a stop', async () => {
    const log: string[] = [];
    const runtime = createRuntime({ serviceId: 'orders', logger: silent, dependencies: { db: tracked('db', log) } });

    await runtime.ensureStarted();
    await runtime.stop();
    await runtime.ensureStarted();

    expect(log).toEqual(['start db', 'stop db', 'start db']);
    expect(runtime.state).toBe('running');
  });

  it('rejects while the runtime is stopping', async () => {
    const gate = deferred();
    const runtime = createRuntime({
      serviceId: 'orders',
      logger: silent,
      dependencies: { db: tracked('db', [], { onStop: () => gate.promise }) },
    });
    await runtime.ensureStarted();

    const stopping = runtime.stop();
    await expect(runtime.ensureStarted()).rejects.toThrow(/stopping/);
    gate.resolve();
    await stopping;
  });
});

describe('createRuntime — a dependency restarted while the runtime is not running', () => {
  /** A runtime whose `db` fails to start until `up` is called; `cache` starts after it. */
  function withDatabaseDown(cache: { onStart?: () => void } = {}) {
    const log: string[] = [];
    let isUp = false;
    const db = tracked('db', log, {
      onStart() {
        if (!isUp) throw new Error('db is down');
      },
    });
    const runtime = createRuntime({
      serviceId: 'orders',
      logger: silent,
      dependencies: { db, cache: tracked('cache', log, cache) },
      health: { checkCacheMs: 0 },
    });
    return { log, runtime, up: () => { isUp = true; } };
  }

  it('starts the rest after a failed start, and leaves the restarted one running', async () => {
    const { log, runtime, up } = withDatabaseDown();
    await expect(runtime.ensureStarted()).rejects.toThrow('db is down');
    up();
    await restartDependency(runtime, 'db');
    log.length = 0;

    await runtime.ensureStarted();

    expect(log).toEqual(['start cache']);
    expect(runtime.state).toBe('running');
  });

  it('turns ready on the next health poll', async () => {
    const { runtime, up } = withDatabaseDown();
    await expect(runtime.ensureStarted()).rejects.toThrow('db is down');
    up();
    await restartDependency(runtime, 'db');

    expect(await runtime.checkHealth()).toEqual({ status: 'ok', ready: true, dependencies: { db: 'running', cache: 'running' } });
  });

  it('starts the rest when the restart came before any start', async () => {
    const { log, runtime, up } = withDatabaseDown();
    up();
    await restartDependency(runtime, 'db');

    await runtime.ensureStarted();

    expect(log).toEqual(['start db', 'start cache']);
    expect(runtime.state).toBe('running');
  });

  it('stops the restarted one too when a later one fails, and starts it again on the next try', async () => {
    let cacheFails = true;
    const { log, runtime, up } = withDatabaseDown({
      onStart() {
        if (cacheFails) throw new Error('cache is down');
      },
    });
    up();
    await restartDependency(runtime, 'db');
    log.length = 0;

    await expect(runtime.ensureStarted()).rejects.toThrow('cache is down');
    expect(log).toEqual(['start cache', 'stop db']);

    cacheFails = false;
    await runtime.ensureStarted();
    expect(log).toEqual(['start cache', 'stop db', 'start db', 'start cache']);
  });

  it('starts the rest when the restart came after a stop', async () => {
    const { log, runtime, up } = withDatabaseDown();
    up();
    await runtime.ensureStarted();
    await runtime.stop();
    await restartDependency(runtime, 'db');
    log.length = 0;

    await runtime.ensureStarted();

    expect(log).toEqual(['start cache']);
    expect(runtime.state).toBe('running');
  });

  it('starts after a client was reset between a failed start and the next', async () => {
    let isUp = false;
    const db = tracked('db', [], {
      onStart() {
        if (!isUp) throw new Error('db is down');
      },
    });
    const inventory = createHttpClient({ stock: async (): Promise<number> => 3 }, { name: 'inventory' });
    const runtime = createRuntime({ serviceId: 'orders', logger: silent, dependencies: { db }, clients: { inventory } });
    await expect(runtime.ensureStarted()).rejects.toThrow('db is down');
    isUp = true;
    await resetClient(runtime, 'inventory');

    await runtime.ensureStarted();

    expect(runtime.state).toBe('running');
    expect(inventory.status).toBe('running');
  });

  it('stops the restarted one with the others', async () => {
    const { runtime, up } = withDatabaseDown();
    up();
    await restartDependency(runtime, 'db');
    await runtime.ensureStarted();

    expect(await runtime.stop()).toEqual({ stopped: ['cache', 'db'], failed: [], timedOut: [] });
  });

  it('stops the restarted one when the stop comes before the next start', async () => {
    const { log, runtime, up } = withDatabaseDown();
    await expect(runtime.ensureStarted()).rejects.toThrow('db is down');
    up();
    await restartDependency(runtime, 'db');
    log.length = 0;

    await expect(runtime.stop()).resolves.toEqual({ stopped: ['db'], failed: [], timedOut: [] });

    expect(log).toEqual(['stop db']);
    expect(runtime.state).toBe('stopped');
  });

  it('stops the restarted one when it was paused since', async () => {
    const { log, runtime, up } = withDatabaseDown();
    await expect(runtime.ensureStarted()).rejects.toThrow('db is down');
    up();
    await restartDependency(runtime, 'db');
    await pauseDependency(runtime, 'db');
    log.length = 0;

    await expect(runtime.stop()).resolves.toEqual({ stopped: ['db'], failed: [], timedOut: [] });

    expect(log).toEqual(['stop db']);
  });

  it('goes on when the dependency it is starting is restarted', async () => {
    const log: string[] = [];
    const gate = deferred();
    let dbStarts = 0;
    const db = tracked('db', log, {
      async onStart() {
        if (++dbStarts === 1) await gate.promise;
      },
    });
    const runtime = createRuntime({ serviceId: 'orders', logger: silent, dependencies: { db, cache: tracked('cache', log) } });
    const starting = runtime.ensureStarted();

    await expect(restartDependency(runtime, 'db')).resolves.toMatchObject({ status: 200 });
    gate.resolve();
    await starting;

    expect(log).toEqual(['start db', 'stop db', 'start db', 'start cache']);
    expect(runtime.state).toBe('running');
    expect(db.status).toBe('running');
  });

  it('stops one whose restart is still running when the stop comes', async () => {
    const log: string[] = [];
    const reopening = deferred();
    let dbStarts = 0;
    const db = tracked('db', log, {
      async onStart() {
        if (++dbStarts === 1) throw new Error('db is down');
        await reopening.promise;
      },
    });
    const runtime = createRuntime({ serviceId: 'orders', logger: silent, dependencies: { db } });
    await expect(runtime.ensureStarted()).rejects.toThrow('db is down');
    const restarting = restartDependency(runtime, 'db');
    await vi.waitFor(() => expect(dbStarts).toBe(2));
    log.length = 0;

    await expect(runtime.stop()).resolves.toEqual({ stopped: ['db'], failed: [], timedOut: [] });
    reopening.resolve();

    await expect(restarting).resolves.toMatchObject({ status: 500 });
    expect(log).toEqual(['stop db', 'stop db']);
    expect(db.status).toBe('stopped');
  });

  it('closes a restart that a rollback overtook, and starts it again on the next try', async () => {
    const log: string[] = [];
    const reopening = deferred();
    const cacheStart = deferred();
    let dbStarts = 0;
    let cacheIsDown = true;
    const db = tracked('db', log, {
      async onStart() {
        if (++dbStarts === 2) await reopening.promise;
      },
    });
    const cache = tracked('cache', log, {
      async onStart() {
        await cacheStart.promise;
        if (cacheIsDown) throw new Error('cache is down');
      },
    });
    const runtime = createRuntime({ serviceId: 'orders', logger: silent, dependencies: { db, cache } });
    const starting = runtime.ensureStarted();
    await vi.waitFor(() => expect(log).toContain('start cache'));
    const restarting = restartDependency(runtime, 'db');
    await vi.waitFor(() => expect(dbStarts).toBe(2));
    cacheStart.resolve();
    await expect(starting).rejects.toThrow('cache is down');
    log.length = 0;

    reopening.resolve();

    await expect(restarting).resolves.toMatchObject({ status: 500 });
    expect(log).toEqual(['stop db']);
    expect(db.status).toBe('stopped');

    cacheIsDown = false;
    await runtime.ensureStarted();
    expect(log).toEqual(['stop db', 'start db', 'start cache']);
    expect(runtime.state).toBe('running');
  });

  it('still starts an entry that read running before any start, as a client does', async () => {
    const start = vi.fn(async () => undefined);
    const inventory: Dependency = { name: 'inventory', status: 'running', start, stop: async () => undefined };
    const runtime = createRuntime({ serviceId: 'orders', logger: silent, clients: { inventory } });

    await runtime.ensureStarted();

    expect(start).toHaveBeenCalledTimes(1);
  });

  it('still refuses a dependency that was started before the runtime was made', async () => {
    const db = tracked('db', []);
    await db.start();
    const runtime = createRuntime({ serviceId: 'orders', logger: silent, dependencies: { db } });

    await expect(runtime.ensureStarted()).rejects.toThrow('already running');
  });
});

describe('createRuntime — stop', () => {
  it('reports a dependency whose stop outlasts the timeout, and stops the rest', async () => {
    const log: string[] = [];
    const runtime = createRuntime({
      serviceId: 'orders',
      logger: silent,
      stopTimeoutMs: 10,
      dependencies: {
        db: tracked('db', log),
        slow: tracked('slow', log, { onStop: () => new Promise<void>(() => {}) }),
      },
    });
    await runtime.ensureStarted();

    const result = await runtime.stop();

    expect(result).toEqual({ stopped: ['db'], failed: [], timedOut: ['slow'] });
    expect(log).toContain('stop db');
    expect(runtime.state).toBe('stopped');
  });

  it('reports a dependency whose stop throws, and stops the rest', async () => {
    const runtime = createRuntime({
      serviceId: 'orders',
      logger: silent,
      dependencies: {
        db: tracked('db', []),
        bad: tracked('bad', [], { onStop: () => { throw new Error('stuck'); } }),
      },
    });
    await runtime.ensureStarted();

    const result = await runtime.stop();

    expect(result).toEqual({ stopped: ['db'], failed: ['bad'], timedOut: [] });
  });

  it('does nothing before a start', async () => {
    const log: string[] = [];
    const runtime = createRuntime({ serviceId: 'orders', logger: silent, dependencies: { db: tracked('db', log) } });

    const result = await runtime.stop();

    expect(result).toEqual({ stopped: [], failed: [], timedOut: [] });
    expect(log).toEqual([]);
    expect(runtime.state).toBe('idle');
  });

  it('waits for a start in progress, then stops', async () => {
    const log: string[] = [];
    const gate = deferred();
    const runtime = createRuntime({
      serviceId: 'orders',
      logger: silent,
      dependencies: { db: tracked('db', log, { onStart: () => gate.promise }) },
    });

    const starting = runtime.ensureStarted();
    const stopping = runtime.stop();
    gate.resolve();
    await starting;
    await stopping;

    expect(log).toEqual(['start db', 'stop db']);
    expect(runtime.state).toBe('stopped');
  });

  it('refuses a start retried from the rejection of the one it waited for', async () => {
    const log: string[] = [];
    const gate = deferred();
    let isDown = true;
    const db = tracked('db', log, {
      async onStart() {
        await gate.promise;
        if (isDown) throw new Error('db is down');
      },
    });
    const runtime = createRuntime({ serviceId: 'orders', logger: silent, dependencies: { db } });
    const retried = runtime.ensureStarted().catch(() => {
      isDown = false;
      return runtime.ensureStarted();
    });
    const outcome = expect(retried).rejects.toThrow('createRuntime: "orders" is stopping');

    const stopping = runtime.stop();
    gate.resolve();
    await stopping;

    await outcome;
    expect(log).toEqual(['start db']);
    expect(runtime.state).toBe('stopped');

    await runtime.ensureStarted();
    expect(runtime.state).toBe('running');
  });

  it('lets a call join the start it waits for', async () => {
    const log: string[] = [];
    const gate = deferred();
    const runtime = createRuntime({
      serviceId: 'orders',
      logger: silent,
      dependencies: { db: tracked('db', log, { onStart: () => gate.promise }) },
    });
    const starting = runtime.ensureStarted();
    const stopping = runtime.stop();

    const joined = runtime.ensureStarted();
    gate.resolve();

    await expect(Promise.all([starting, joined])).resolves.toEqual([undefined, undefined]);
    await stopping;
    expect(log).toEqual(['start db', 'stop db']);
  });

  it('does not refuse a start that follows a stop with nothing to stop', async () => {
    const runtime = createRuntime({ serviceId: 'orders', logger: silent, dependencies: { db: tracked('db', []) } });

    const stopping = runtime.stop();
    await runtime.ensureStarted();

    await stopping;
    expect(runtime.state).toBe('running');
  });

  it('closes a dependency that a health poll was restarting, once its start settles', async () => {
    const log: string[] = [];
    const reopening = deferred();
    let dbStarts = 0;
    const db = tracked('db', log, {
      async onStart() {
        dbStarts++;
        if (dbStarts === 2) throw new Error('db is down');
        if (dbStarts === 3) await reopening.promise;
      },
    });
    const runtime = createRuntime({
      serviceId: 'orders',
      logger: silent,
      dependencies: { db },
      health: { checkTimeoutMs: 5, checkCacheMs: 0 },
    });
    await runtime.ensureStarted();
    await restartDependency(runtime, 'db');
    await runtime.checkHealth();
    expect(db.status).toBe('starting');
    await runtime.stop();
    log.length = 0;

    reopening.resolve();

    await vi.waitFor(() => expect(log).toEqual(['stop db']));
    expect(db.status).toBe('stopped');
  });

  it('stops once for concurrent calls', async () => {
    const log: string[] = [];
    const runtime = createRuntime({ serviceId: 'orders', logger: silent, dependencies: { db: tracked('db', log) } });
    await runtime.ensureStarted();

    const [first, second] = await Promise.all([runtime.stop(), runtime.stop()]);

    expect(log).toEqual(['start db', 'stop db']);
    expect(second).toEqual(first);
  });
});

describe('createRuntime — stop during a start that hangs', () => {
  /** A runtime whose `db` hangs in its start until `gate` opens; `cache` starts before it, `queue` after. */
  function withHangingDatabase() {
    const log: string[] = [];
    const gate = deferred();
    const link = { hangs: true, down: false };
    const db = tracked('db', log, {
      async onStart() {
        if (link.hangs) await gate.promise;
        if (link.down) throw new Error('db is down');
      },
    });
    const runtime = createRuntime({
      serviceId: 'orders',
      logger: silent,
      dependencies: { cache: tracked('cache', log), db, queue: tracked('queue', log) },
      stopTimeoutMs: 10,
    });
    const starting = runtime.ensureStarted();
    starting.catch(() => undefined);
    return { db, gate, link, log, runtime, starting };
  }

  it('gives up on the start after stopTimeoutMs, and stops what had started', async () => {
    const { log, runtime } = withHangingDatabase();

    await expect(runtime.stop()).resolves.toEqual({ stopped: ['cache'], failed: [], timedOut: ['db'] });

    expect(log).toEqual(['start cache', 'start db', 'stop cache']);
    expect(runtime.state).toBe('stopped');
    await expect(runtime.checkHealth()).resolves.toMatchObject({ ready: false });
  });

  it('rejects the calls that waited for that start', async () => {
    const { runtime, starting } = withHangingDatabase();

    await runtime.stop();

    await expect(starting).rejects.toThrow('createRuntime: "orders" was stopped while "db" was starting');
  });

  it('closes what that start opens later, and starts nothing after it', async () => {
    const { db, gate, log, runtime } = withHangingDatabase();
    await runtime.stop();
    log.length = 0;

    gate.resolve();

    await vi.waitFor(() => expect(db.status).toBe('stopped'));
    expect(log).toEqual(['stop db']);
    expect(runtime.state).toBe('stopped');
  });

  it('refuses a new start until that one has settled, then starts again', async () => {
    const { db, gate, link, log, runtime } = withHangingDatabase();
    await runtime.stop();
    link.hangs = false;
    log.length = 0;

    await expect(runtime.ensureStarted()).rejects.toThrow('createRuntime: "orders" cannot start until the last start of "db" has settled');
    expect(log).toEqual([]);
    expect(runtime.state).toBe('stopped');
    gate.resolve();
    await vi.waitFor(() => expect(db.status).toBe('stopped'));
    log.length = 0;
    await runtime.ensureStarted();

    expect(log).toEqual(['start cache', 'start db', 'start queue']);
    expect(runtime.state).toBe('running');
  });

  it('starts again after that start failed late', async () => {
    const { db, gate, link, log, runtime } = withHangingDatabase();
    await runtime.stop();
    log.length = 0;
    link.down = true;

    gate.resolve();
    await vi.waitFor(() => expect(db.status).toBe('error'));
    expect(log).toEqual([]);
    link.down = false;
    await runtime.ensureStarted();

    expect(runtime.state).toBe('running');
  });

  it('gives up once for concurrent stops, and leaves the late close to the start', async () => {
    const { db, gate, log, runtime } = withHangingDatabase();

    const [first, second] = await Promise.all([runtime.stop(), runtime.stop()]);
    gate.resolve();
    await vi.waitFor(() => expect(db.status).toBe('stopped'));

    expect(second).toEqual(first);
    expect(log).toEqual(['start cache', 'start db', 'stop cache', 'stop db']);
  });

  it('waits for a rollback that outlasts the limit, since each of its stops has its own', async () => {
    const log: string[] = [];
    const hang = () => new Promise<void>(() => undefined);
    const runtime = createRuntime({
      serviceId: 'orders',
      logger: silent,
      dependencies: {
        cache: tracked('cache', log),
        slow: tracked('slow', log, { onStop: hang }),
        slower: tracked('slower', log, { onStop: hang }),
        db: tracked('db', log, { onStart: () => Promise.reject(new Error('db is down')) }),
      },
      stopTimeoutMs: 10,
    });
    const starting = runtime.ensureStarted();
    starting.catch(() => undefined);

    await expect(runtime.stop()).resolves.toEqual({ stopped: [], failed: [], timedOut: [] });

    await expect(starting).rejects.toThrow('db is down');
    expect(log.slice(-3)).toEqual(['stop slower', 'stop slow', 'stop cache']);
    expect(runtime.state).toBe('stopped');
  });

  it('gives up on a hanging start that a health poll had retried', async () => {
    const starts: (() => Promise<void>)[] = [
      () => Promise.reject(new Error('db is down')),
      () => new Promise<void>(() => undefined),
    ];
    const db = createDependency({ name: 'db', onStart: () => starts.shift()!() });
    const runtime = createRuntime({ serviceId: 'orders', logger: silent, dependencies: { db }, stopTimeoutMs: 10 });
    await expect(runtime.ensureStarted()).rejects.toThrow('db is down');
    const poll = runtime.checkHealth();

    await expect(runtime.stop()).resolves.toEqual({ stopped: [], failed: [], timedOut: ['db'] });

    await expect(poll).resolves.toMatchObject({ ready: false });
    expect(runtime.state).toBe('stopped');
  });

  it('stops a client that had started before the one that hangs', async () => {
    const inventory = createHttpClient({ stock: async (): Promise<number> => 3 }, { name: 'inventory' });
    const billing = tracked('billing', [], { onStart: () => new Promise<void>(() => undefined) });
    const runtime = createRuntime({ serviceId: 'orders', logger: silent, clients: { inventory, billing }, stopTimeoutMs: 10 });
    runtime.ensureStarted().catch(() => undefined);

    await expect(runtime.stop()).resolves.toEqual({ stopped: ['inventory'], failed: [], timedOut: ['billing'] });

    expect(inventory.status).toBe('stopped');
  });

  it('stops a dependency restarted before the retried start hung', async () => {
    const log: string[] = [];
    let isUp = false;
    const db = tracked('db', log, {
      onStart() {
        if (!isUp) throw new Error('db is down');
        return new Promise<void>(() => undefined);
      },
    });
    const cache = tracked('cache', log);
    const runtime = createRuntime({ serviceId: 'orders', logger: silent, dependencies: { db, cache }, stopTimeoutMs: 10 });
    await expect(runtime.ensureStarted()).rejects.toThrow('db is down');
    await restartDependency(runtime, 'cache');
    isUp = true;
    runtime.ensureStarted().catch(() => undefined);

    await expect(runtime.stop()).resolves.toEqual({ stopped: ['cache'], failed: [], timedOut: ['db'] });
  });
});

describe('createRuntime — health', () => {
  it('follows the runtime through start and stop', async () => {
    const runtime = createRuntime({ serviceId: 'orders', logger: silent, dependencies: { db: tracked('db', []) } });

    expect(runtime.health()).toEqual({ status: 'degraded', ready: true, dependencies: { db: 'stopped' } });
    await runtime.ensureStarted();
    expect(runtime.health()).toEqual({ status: 'ok', ready: true, dependencies: { db: 'running' } });
    await runtime.stop();
    expect(runtime.health()).toEqual({ status: 'error', ready: false, dependencies: { db: 'stopped' } });
  });
});

/** A dependency or client whose status a test sets directly; its start and stop leave it as it is. */
type Fake = Dependency & { status: DependencyStatus };

function fake(name: string, options: { status?: DependencyStatus; required?: boolean; check?: (signal: AbortSignal) => Promise<void>; onStop?: () => Promise<void> } = {}): Fake {
  return {
    name,
    status: options.status ?? 'running',
    start: async () => undefined,
    stop: options.onStop ?? (async () => undefined),
    ...(options.check !== undefined && { check: options.check }),
    ...(options.required !== undefined && { required: options.required }),
  };
}

/** A dependency that fails to start while `link.down` is true. */
function flaky(name: string, link: { down: boolean }, starts: { count: number }): Dependency {
  return createDependency({
    name,
    onStart() {
      starts.count += 1;
      if (link.down) throw Object.assign(new Error('fault'), { code: 'ECONNREFUSED' });
    },
  });
}

/** A logger that keeps each line's level and message. */
function recordingLogger(): { logger: Logger; lines: { level: string; msg: string | undefined; fields: object }[] } {
  const lines: { level: string; msg: string | undefined; fields: object }[] = [];
  const at = (level: string) => (fields: object | string, msg?: string): void => {
    lines.push(typeof fields === 'string'
      ? { level, msg: fields, fields: {} }
      : { level, msg, fields });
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

describe('createRuntime — health over own statuses', () => {
  it('counts a client in error only when it is required', () => {
    const loose = createRuntime({ serviceId: 'orders', logger: silent, clients: { auth: fake('auth', { status: 'error' }) } });
    const strict = createRuntime({ serviceId: 'orders', logger: silent, clients: { auth: fake('auth', { status: 'error', required: true }) } });

    expect(loose.health()).toEqual({ status: 'error', ready: true, dependencies: { auth: 'error' } });
    expect(strict.health()).toEqual({ status: 'error', ready: false, dependencies: { auth: 'error' } });
  });

  it('counts a dependency in error with required unset, and not with required false', () => {
    const counted = createRuntime({ serviceId: 'orders', logger: silent, dependencies: { db: fake('db', { status: 'error' }) } });
    const ignored = createRuntime({ serviceId: 'orders', logger: silent, dependencies: { db: fake('db', { status: 'error', required: false }) } });

    expect(counted.health().ready).toBe(false);
    expect(ignored.health().ready).toBe(true);
  });

  it('is not ready while stopping or once stopped, though every entry reads running', async () => {
    const gate = deferred();
    const runtime = createRuntime({ serviceId: 'orders', logger: silent, dependencies: { db: fake('db', { onStop: () => gate.promise }) } });
    await runtime.ensureStarted();
    expect(runtime.health().ready).toBe(true);

    const stopping = runtime.stop();
    await Promise.resolve();
    expect(runtime.state).toBe('stopping');
    expect(runtime.health()).toEqual({ status: 'ok', ready: false, dependencies: { db: 'running' } });
    gate.resolve();
    await stopping;
    expect(runtime.health()).toEqual({ status: 'ok', ready: false, dependencies: { db: 'running' } });
  });
});

describe('createRuntime — checkHealth while running', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reads a running dependency whose check rejects as error, leaving its own status and health() alone', async () => {
    const { logger, lines } = recordingLogger();
    let healthy = false;
    const db = createDependency({
      name: 'db',
      check: () => healthy
        ? Promise.resolve()
        : Promise.reject(Object.assign(new Error('fault'), { code: 'ECONNREFUSED' })),
    });
    const runtime = createRuntime({ serviceId: 'orders', logger, dependencies: { db }, health: { checkCacheMs: 0 } });
    await runtime.ensureStarted();

    await expect(runtime.checkHealth()).resolves.toEqual({ status: 'error', ready: false, dependencies: { db: 'error' } });
    expect(db.status).toBe('running');
    expect(runtime.health()).toEqual({ status: 'ok', ready: true, dependencies: { db: 'running' } });
    expect(lines.filter((line) => line.level === 'warn').map((line) => line.msg)).toEqual(['dependency check failed']);

    healthy = true;
    await expect(runtime.checkHealth()).resolves.toEqual({ status: 'ok', ready: true, dependencies: { db: 'running' } });
    expect(lines.filter((line) => line.msg === 'dependency check recovered')).toHaveLength(1);
  });

  it('runs each check once for concurrent calls and within the cache window', async () => {
    const check = vi.fn(() => Promise.resolve());
    const runtime = createRuntime({
      serviceId: 'orders',
      logger: silent,
      dependencies: { db: fake('db', { check }) },
      health: { checkCacheMs: 1_000 },
    });
    await runtime.ensureStarted();

    const reports = await Promise.all([runtime.checkHealth(), runtime.checkHealth(), runtime.checkHealth()]);
    expect(check).toHaveBeenCalledTimes(1);
    expect(reports.every((report) => report.ready)).toBe(true);

    await advance(999);
    await runtime.checkHealth();
    expect(check).toHaveBeenCalledTimes(1);
    await advance(1);
    await runtime.checkHealth();
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('fails a hanging check at checkTimeoutMs and aborts its signal', async () => {
    const signals: AbortSignal[] = [];
    const db = fake('db', { check: (signal) => {
      signals.push(signal);
      return new Promise<void>(() => undefined);
    } });
    const runtime = createRuntime({ serviceId: 'orders', logger: silent, dependencies: { db }, health: { checkTimeoutMs: 50 } });
    await runtime.ensureStarted();

    let settled: unknown;
    void runtime.checkHealth().then((report) => { settled = report; });
    await advance(49);
    expect(settled).toBeUndefined();
    await advance(1);

    expect(settled).toEqual({ status: 'error', ready: false, dependencies: { db: 'error' } });
    expect(signals[0]?.aborted).toBe(true);
  });

  it('counts a client in error only when it is required, and checks it in error', async () => {
    const check = vi.fn(() => Promise.resolve());
    const loose = createRuntime({ serviceId: 'orders', logger: silent, clients: { auth: fake('auth', { check }) } });
    const strict = createRuntime({ serviceId: 'orders', logger: silent, clients: { auth: fake('auth', { required: true }) } });
    await loose.ensureStarted();
    await strict.ensureStarted();
    loose.clients.auth.status = 'error';
    strict.clients.auth.status = 'error';

    await expect(loose.checkHealth()).resolves.toEqual({ status: 'error', ready: true, dependencies: { auth: 'error' } });
    await expect(strict.checkHealth()).resolves.toEqual({ status: 'error', ready: false, dependencies: { auth: 'error' } });
    expect(check).toHaveBeenCalledTimes(1);
  });
});

describe('createRuntime — checkHealth outside running', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps a lazy runtime lazy and ready before its first start', async () => {
    const check = vi.fn(() => Promise.resolve());
    const starts = { count: 0 };
    const runtime = createRuntime({
      serviceId: 'orders',
      logger: silent,
      dependencies: { db: flaky('db', { down: false }, starts), cache: fake('cache', { status: 'stopped', check }) },
    });

    await expect(runtime.checkHealth()).resolves.toEqual({ status: 'degraded', ready: true, dependencies: { db: 'stopped', cache: 'stopped' } });
    expect(starts.count).toBe(0);
    expect(check).not.toHaveBeenCalled();
    expect(runtime.state).toBe('idle');
  });

  it('runs no check while stopping, and answers not ready', async () => {
    const gate = deferred();
    const check = vi.fn(() => Promise.resolve());
    const runtime = createRuntime({ serviceId: 'orders', logger: silent, dependencies: { db: fake('db', { check, onStop: () => gate.promise }) } });
    await runtime.ensureStarted();

    const stopping = runtime.stop();
    await flush();
    await expect(runtime.checkHealth()).resolves.toEqual({ status: 'ok', ready: false, dependencies: { db: 'running' } });
    gate.resolve();
    await stopping;
    await expect(runtime.checkHealth()).resolves.toMatchObject({ ready: false });
    expect(check).not.toHaveBeenCalled();
  });

  it('retries a failed start once per cache window, and starts once the dependency is back', async () => {
    const link = { down: true };
    const starts = { count: 0 };
    const runtime = createRuntime({
      serviceId: 'orders',
      logger: silent,
      dependencies: { db: flaky('db', link, starts) },
      health: { checkCacheMs: 1_000 },
    });
    await expect(runtime.ensureStarted()).rejects.toThrow('fault');
    expect(starts.count).toBe(1);

    await expect(runtime.checkHealth()).resolves.toEqual({ status: 'error', ready: false, dependencies: { db: 'error' } });
    expect(starts.count).toBe(2);
    await advance(999);
    await expect(runtime.checkHealth()).resolves.toMatchObject({ ready: false });
    expect(starts.count).toBe(2);

    link.down = false;
    await advance(1);
    await expect(runtime.checkHealth()).resolves.toEqual({ status: 'ok', ready: true, dependencies: { db: 'running' } });
    expect(starts.count).toBe(3);
    expect(runtime.state).toBe('running');
  });

  it('shares one start retry among concurrent calls, each answering its outcome', async () => {
    let starts = 0;
    const db = createDependency({
      name: 'db',
      async onStart() {
        starts += 1;
        await Promise.resolve();
        throw new Error('fault');
      },
    });
    const runtime = createRuntime({ serviceId: 'orders', logger: silent, dependencies: { db } });
    await expect(runtime.ensureStarted()).rejects.toThrow('fault');

    const reports = await Promise.all([runtime.checkHealth(), runtime.checkHealth()]);

    expect(starts).toBe(2);
    expect(reports).toEqual([
      { status: 'error', ready: false, dependencies: { db: 'error' } },
      { status: 'error', ready: false, dependencies: { db: 'error' } },
    ]);
  });

  it('is not ready while a start retry outlasts checkTimeoutMs, and leaves it running', async () => {
    const link = { down: true };
    const gate = deferred();
    const db = createDependency({
      name: 'db',
      async onStart() {
        if (link.down) throw new Error('fault');
        await gate.promise;
      },
    });
    const runtime = createRuntime({ serviceId: 'orders', logger: silent, dependencies: { db }, health: { checkTimeoutMs: 50 } });
    await expect(runtime.ensureStarted()).rejects.toThrow('fault');
    link.down = false;

    let settled: unknown;
    void runtime.checkHealth().then((report) => { settled = report; });
    await advance(49);
    expect(settled).toBeUndefined();
    await advance(1);

    expect(settled).toEqual({ status: 'error', ready: false, dependencies: { db: 'error' } });
    expect(runtime.state).toBe('starting');
    await expect(runtime.checkHealth()).resolves.toEqual({ status: 'error', ready: false, dependencies: { db: 'error' } });
    expect(runtime.health()).toEqual({ status: 'degraded', ready: true, dependencies: { db: 'starting' } });

    gate.resolve();
    await flush();
    expect(runtime.state).toBe('running');
    await expect(runtime.checkHealth()).resolves.toEqual({ status: 'ok', ready: true, dependencies: { db: 'running' } });
  });

  it('is not ready while a request retries the failed start, though no poll began it', async () => {
    const link = { down: true };
    const gate = deferred();
    const db = createDependency({
      name: 'db',
      async onStart() {
        if (link.down) throw new Error('fault');
        await gate.promise;
      },
    });
    const runtime = createRuntime({ serviceId: 'orders', logger: silent, dependencies: { db } });
    await expect(runtime.ensureStarted()).rejects.toThrow('fault');
    link.down = false;

    const starting = runtime.ensureStarted();

    await expect(runtime.checkHealth()).resolves.toEqual({ status: 'error', ready: false, dependencies: { db: 'error' } });
    gate.resolve();
    await starting;
    await expect(runtime.checkHealth()).resolves.toMatchObject({ ready: true });
  });

  it('is not ready while the retry hangs on a later dependency than the one that failed', async () => {
    const link = { down: true };
    const queue = createDependency({ name: 'queue', onStart: () => new Promise<void>(() => undefined) });
    const runtime = createRuntime({
      serviceId: 'orders',
      logger: silent,
      dependencies: { db: flaky('db', link, { count: 0 }), queue },
      health: { checkTimeoutMs: 50 },
    });
    await expect(runtime.ensureStarted()).rejects.toThrow('fault');
    link.down = false;

    const poll = runtime.checkHealth();
    await flush();
    await advance(50);

    await expect(poll).resolves.toEqual({ status: 'error', ready: false, dependencies: { db: 'running', queue: 'error' } });
  });

  it('is not ready after a failed start until one succeeds, though the entry that fails is optional', async () => {
    const link = { down: true };
    const gate = deferred();
    const cache = createDependency({
      name: 'cache',
      required: false,
      async onStart() {
        if (link.down) throw new Error('fault');
        await gate.promise;
      },
    });
    const runtime = createRuntime({
      serviceId: 'orders',
      logger: silent,
      dependencies: { cache, db: flaky('db', { down: false }, { count: 0 }) },
      health: { checkTimeoutMs: 50, checkCacheMs: 100 },
    });
    const notReady = { status: 'error', ready: false, dependencies: { cache: 'error', db: 'stopped' } };
    await expect(runtime.ensureStarted()).rejects.toThrow('fault');

    await expect(runtime.checkHealth()).resolves.toEqual(notReady);
    expect(runtime.state).toBe('idle');

    link.down = false;
    await advance(100);
    const poll = runtime.checkHealth();
    await advance(50);
    await expect(poll).resolves.toEqual(notReady);
    expect(runtime.state).toBe('starting');

    gate.resolve();
    await flush();
    await expect(runtime.checkHealth()).resolves.toEqual({ status: 'ok', ready: true, dependencies: { cache: 'running', db: 'running' } });
  });

  it('forgets a failed start once one succeeds, so a slow start after a stop is ready', async () => {
    const gate = deferred();
    const starts: (() => Promise<void>)[] = [
      () => Promise.reject(new Error('fault')),
      () => Promise.resolve(),
      () => gate.promise,
    ];
    const db = createDependency({ name: 'db', onStart: () => starts.shift()!() });
    const runtime = createRuntime({ serviceId: 'orders', logger: silent, dependencies: { db } });
    await expect(runtime.ensureStarted()).rejects.toThrow('fault');
    await runtime.ensureStarted();
    await runtime.stop();

    const slow = runtime.ensureStarted();

    await expect(runtime.checkHealth()).resolves.toEqual({ status: 'degraded', ready: true, dependencies: { db: 'starting' } });
    gate.resolve();
    await slow;
  });

  it('stays ready through a slow first start, and through a restart after a stop', async () => {
    const gates = [deferred(), deferred()];
    let starts = 0;
    const db = createDependency({
      name: 'db',
      onStart() {
        starts += 1;
        return gates[starts - 1]!.promise;
      },
    });
    const runtime = createRuntime({ serviceId: 'orders', logger: silent, dependencies: { db } });
    const starting = { status: 'degraded', ready: true, dependencies: { db: 'starting' } };

    const first = runtime.ensureStarted();
    await expect(runtime.checkHealth()).resolves.toEqual(starting);
    gates[0]!.resolve();
    await first;
    await runtime.stop();

    const second = runtime.ensureStarted();
    await expect(runtime.checkHealth()).resolves.toEqual(starting);
    gates[1]!.resolve();
    await second;
  });

  it('does not retry the start of a runtime that started and stopped', async () => {
    const starts = { count: 0 };
    const runtime = createRuntime({ serviceId: 'orders', logger: silent, dependencies: { db: flaky('db', { down: false }, starts) } });
    await runtime.ensureStarted();
    await runtime.stop();

    await runtime.checkHealth();

    expect(starts.count).toBe(1);
    expect(runtime.state).toBe('stopped');
  });

  it('does not start on a poll once stopped after a failed start', async () => {
    const link = { down: true };
    const starts = { count: 0 };
    const runtime = createRuntime({
      serviceId: 'orders',
      logger: silent,
      dependencies: { db: flaky('db', link, starts) },
      health: { checkCacheMs: 100 },
    });
    await expect(runtime.ensureStarted()).rejects.toThrow('fault');

    await expect(runtime.stop()).resolves.toEqual({ stopped: [], failed: [], timedOut: [] });
    link.down = false;
    await advance(100);

    await expect(runtime.checkHealth()).resolves.toEqual({ status: 'error', ready: false, dependencies: { db: 'error' } });
    expect(starts.count).toBe(1);
    expect(runtime.state).toBe('stopped');
  });

  it('does not start on a poll after a stop that came during a first start that fails', async () => {
    const gate = deferred();
    const starts: (() => Promise<void>)[] = [
      () => gate.promise.then(() => Promise.reject(new Error('fault'))),
      () => Promise.resolve(),
    ];
    const db = createDependency({ name: 'db', onStart: () => starts.shift()!() });
    const runtime = createRuntime({ serviceId: 'orders', logger: silent, dependencies: { db } });

    const starting = runtime.ensureStarted();
    const stopping = runtime.stop();
    gate.resolve();
    await expect(starting).rejects.toThrow('fault');
    await stopping;

    await expect(runtime.checkHealth()).resolves.toMatchObject({ ready: false });
    expect(starts).toHaveLength(1);
    expect(runtime.state).toBe('stopped');
  });

  it('does not start on a poll after a stop that came during a failing retry', async () => {
    const gate = deferred();
    const starts: (() => Promise<void>)[] = [
      () => Promise.reject(new Error('fault')),
      () => gate.promise.then(() => Promise.reject(new Error('fault'))),
      () => Promise.resolve(),
    ];
    const db = createDependency({ name: 'db', onStart: () => starts.shift()!() });
    const runtime = createRuntime({ serviceId: 'orders', logger: silent, dependencies: { db }, health: { checkCacheMs: 100 } });
    await expect(runtime.ensureStarted()).rejects.toThrow('fault');

    const poll = runtime.checkHealth();
    const stopping = runtime.stop();
    gate.resolve();
    await expect(poll).resolves.toMatchObject({ ready: false });
    await stopping;
    await advance(100);

    await expect(runtime.checkHealth()).resolves.toMatchObject({ ready: false });
    expect(starts).toHaveLength(1);
    expect(runtime.state).toBe('stopped');
  });

  it('starts on request after such a stop, and polls retry again when that start fails', async () => {
    const link = { down: true };
    const starts = { count: 0 };
    const runtime = createRuntime({ serviceId: 'orders', logger: silent, dependencies: { db: flaky('db', link, starts) } });
    await expect(runtime.ensureStarted()).rejects.toThrow('fault');
    await runtime.stop();

    await expect(runtime.ensureStarted()).rejects.toThrow('fault');
    link.down = false;

    await expect(runtime.checkHealth()).resolves.toMatchObject({ ready: true });
    expect(starts.count).toBe(3);
    expect(runtime.state).toBe('running');
  });
});

describe('createRuntime — validation', () => {
  it('rejects two entries that share a name', () => {
    expect(() => createRuntime({
      serviceId: 'orders',
      logger: silent,
      dependencies: { db: tracked('inventory', []) },
      clients: { inventory: tracked('inventory', []) },
    })).toThrow(new TypeError('createRuntime: duplicate dependency or client name "inventory"'));
  });

  it.each(['dependencies', 'clients'] as const)('rejects the integer-like key 1 in %s, naming it', (field) => {
    const record = { db: tracked('db', []), 1: tracked('cache', []) };

    expect(() => createRuntime({ serviceId: 'orders', logger: silent, [field]: record })).toThrow(new TypeError(
      `createRuntime: ${field} key "1" is integer-like, and JavaScript would start it before every other key; use a key that is not a whole number`,
    ));
  });

  it('accepts a key that only looks numeric, such as "01"', () => {
    expect(() => createRuntime({ serviceId: 'orders', logger: silent, dependencies: { db: tracked('db', []), '01': tracked('cache', []) } })).not.toThrow();
  });

  it.each(['', '  '])('rejects the blank serviceId %j', (serviceId) => {
    expect(() => createRuntime({ serviceId, logger: silent })).toThrow(new TypeError('createRuntime: serviceId must be a non-empty string'));
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])('rejects the check timeout %d', (checkTimeoutMs) => {
    expect(() => createRuntime({ serviceId: 'orders', logger: silent, health: { checkTimeoutMs } })).toThrow(new TypeError('createRuntime: health.checkTimeoutMs must be a finite number above 0'));
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])('rejects the check cache window %d', (checkCacheMs) => {
    expect(() => createRuntime({ serviceId: 'orders', logger: silent, health: { checkCacheMs } })).toThrow(new TypeError('createRuntime: health.checkCacheMs must be a finite number, 0 or more'));
  });

  it('accepts a cache window of 0', () => {
    expect(() => createRuntime({ serviceId: 'orders', logger: silent, health: { checkCacheMs: 0 } })).not.toThrow();
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])('rejects the stop timeout %d', (stopTimeoutMs) => {
    expect(() => createRuntime({ serviceId: 'orders', logger: silent, stopTimeoutMs })).toThrow(new TypeError('createRuntime: stopTimeoutMs must be a finite number, 0 or more'));
  });
});
