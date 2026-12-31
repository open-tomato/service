import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createDependency } from './dependency.js';

// ---------------------------------------------------------------------------
// Positive: full lifecycle
// ---------------------------------------------------------------------------

describe('createDependency — lifecycle', () => {
  it('starts in "stopped" state', () => {
    const dep = createDependency({ name: 'test' });
    expect(dep.status).toBe('stopped');
  });

  it('transitions stopped → running on successful start', async () => {
    const dep = createDependency({ name: 'test' });
    await dep.start();
    expect(dep.status).toBe('running');
  });

  it('transitions running → stopped on stop', async () => {
    const dep = createDependency({ name: 'test' });
    await dep.start();
    await dep.stop();
    expect(dep.status).toBe('stopped');
  });

  it('full lifecycle: stopped → starting → running → stopped', async () => {
    const events: string[] = [];

    const dep = createDependency({
      name: 'test',
      async onStart() {
        events.push('onStart');
      },
      async onStop() {
        events.push('onStop');
      },
    });

    expect(dep.status).toBe('stopped');
    const startPromise = dep.start();
    // By the time start() is awaited, status will be running
    await startPromise;
    expect(dep.status).toBe('running');
    await dep.stop();
    expect(dep.status).toBe('stopped');
    expect(events).toEqual(['onStart', 'onStop']);
  });

  it('calls onStart hook exactly once', async () => {
    const onStart = vi.fn(async () => {});
    const dep = createDependency({ name: 'test', onStart });
    await dep.start();
    expect(onStart).toHaveBeenCalledTimes(1);
  });

  it('calls onStop hook exactly once', async () => {
    const onStop = vi.fn(async () => {});
    const dep = createDependency({ name: 'test', onStop });
    await dep.start();
    await dep.stop();
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it('stop() is idempotent when already stopped', async () => {
    const onStop = vi.fn(async () => {});
    const dep = createDependency({ name: 'test', onStop });
    // Never started — already stopped
    await dep.stop();
    await dep.stop();
    expect(onStop).toHaveBeenCalledTimes(0);
    expect(dep.status).toBe('stopped');
  });

  it('allows restart from error state', async () => {
    let calls = 0;
    const dep = createDependency({
      name: 'test',
      async onStart() {
        calls++;
        if (calls === 1) throw new Error('first attempt fails');
      },
    });

    await expect(dep.start()).rejects.toThrow('first attempt fails');
    expect(dep.status).toBe('error');

    // Restart from error — should succeed
    await dep.start();
    expect(dep.status).toBe('running');
  });
});

// ---------------------------------------------------------------------------
// Positive: typed client
// ---------------------------------------------------------------------------

describe('createDependency — typed client', () => {
  it('exposes the client on the returned object', async () => {
    const myClient = { query: async () => 'result' };
    const dep = createDependency({ name: 'db', client: myClient });
    expect(dep.client).toBe(myClient);
  });

  it('client is accessible after start', async () => {
    const myClient = { ping: async () => 'pong' };
    const dep = createDependency({ name: 'db', client: myClient });
    await dep.start();
    expect(await dep.client.ping()).toBe('pong');
    await dep.stop();
  });
});

// ---------------------------------------------------------------------------
// Positive: healthDetail
// ---------------------------------------------------------------------------

describe('createDependency — healthDetail', () => {
  it('exposes healthDetail when provided', () => {
    const dep = createDependency({
      name: 'test',
      healthDetail: () => ({ healthy: true }),
    });
    expect(typeof dep.healthDetail).toBe('function');
    expect(dep.healthDetail!()).toEqual({ healthy: true });
  });

  it('does not expose healthDetail when omitted', () => {
    const dep = createDependency({ name: 'test' });
    expect(dep.healthDetail).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Positive: metadata
// ---------------------------------------------------------------------------

describe('createDependency — metadata', () => {
  it('exposes metadata when provided', () => {
    const meta = { host: 'localhost', port: 5432 };
    const dep = createDependency({ name: 'db', metadata: meta });
    expect(dep.metadata).toEqual(meta);
  });

  it('metadata is undefined when not provided', () => {
    const dep = createDependency({ name: 'test' });
    expect(dep.metadata).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Negative: invalid state transitions
// ---------------------------------------------------------------------------

describe('createDependency — invalid transitions', () => {
  it('throws when start() is called on a running dependency', async () => {
    const dep = createDependency({ name: 'test' });
    await dep.start();
    expect(dep.status).toBe('running');
    await expect(dep.start()).rejects.toThrow(/already running/);
  });

  it('throws when start() is called while starting', async () => {
    let resolveStart!: () => void;
    const dep = createDependency({
      name: 'test',
      onStart() {
        return new Promise<void>((resolve) => {
          resolveStart = resolve;
        });
      },
    });

    const firstStart = dep.start();
    // At this point status is "starting"
    expect(dep.status).toBe('starting');
    await expect(dep.start()).rejects.toThrow(/already starting/);

    // Clean up
    resolveStart();
    await firstStart;
  });

  it('transitions to error when onStart rejects', async () => {
    const dep = createDependency({
      name: 'test',
      async onStart() {
        throw new Error('init failed');
      },
    });

    await expect(dep.start()).rejects.toThrow('init failed');
    expect(dep.status).toBe('error');
  });

  it('transitions to stopped even when onStop rejects', async () => {
    const dep = createDependency({
      name: 'test',
      async onStop() {
        throw new Error('cleanup failed');
      },
    });

    await dep.start();
    await expect(dep.stop()).rejects.toThrow('cleanup failed');
    expect(dep.status).toBe('stopped');
  });
});

// ---------------------------------------------------------------------------
// A stop that overtakes a start
// ---------------------------------------------------------------------------

/** A promise with its settlers, for holding a hook open. */
function deferred(): { promise: Promise<void>; resolve: () => void; reject: (err: Error) => void } {
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('createDependency — a stop during a start', () => {
  /** A dependency whose nth `onStart` and nth `onStop` wait for the nth gate, when there is one. */
  function gated(gates: { starts?: readonly Promise<void>[]; stops?: readonly Promise<void>[] }) {
    for (const gate of [...gates.starts ?? [], ...gates.stops ?? []]) gate.catch(() => undefined);
    const log: string[] = [];
    let starts = 0;
    let stops = 0;
    const dep = createDependency({
      name: 'db',
      async onStart() {
        const nth = ++starts;
        log.push(`start ${nth}`);
        await gates.starts?.[nth - 1];
        log.push(`opened ${nth}`);
      },
      async onStop() {
        const nth = ++stops;
        log.push(`stop ${nth}`);
        await gates.stops?.[nth - 1];
        log.push(`closed ${nth}`);
      },
    });
    return { dep, log };
  }

  it('closes what the start opens late, stays stopped, and rejects the start', async () => {
    const opening = deferred();
    const { dep, log } = gated({ starts: [opening.promise] });
    const starting = dep.start();
    await dep.stop();
    log.length = 0;

    opening.resolve();

    await expect(starting).rejects.toThrow('[db] The dependency was stopped while it was starting');
    expect(log).toEqual(['opened 1', 'stop 2', 'closed 2']);
    expect(dep.status).toBe('stopped');
  });

  it('closes it only once the stop in progress has settled', async () => {
    const opening = deferred();
    const closing = deferred();
    const { dep, log } = gated({ starts: [opening.promise], stops: [closing.promise] });
    const starting = dep.start();
    const stopping = dep.stop();
    opening.resolve();
    await vi.waitFor(() => expect(log).toContain('opened 1'));
    expect(log).toEqual(['start 1', 'stop 1', 'opened 1']);

    closing.resolve();
    await stopping;
    await expect(starting).rejects.toThrow('stopped while it was starting');

    expect(log.slice(3)).toEqual(['closed 1', 'stop 2', 'closed 2']);
    expect(dep.status).toBe('stopped');
  });

  it('stays stopped when the start fails late, with that error and no second close', async () => {
    const opening = deferred();
    const { dep, log } = gated({ starts: [opening.promise] });
    const starting = dep.start();
    await dep.stop();

    opening.reject(new Error('db is down'));

    await expect(starting).rejects.toThrow('db is down');
    expect(log).toEqual(['start 1', 'stop 1', 'closed 1']);
    expect(dep.status).toBe('stopped');
  });

  it('gives a failed close as the cause of the rejection', async () => {
    const opening = deferred();
    const closeError = new Error('already closed');
    const { dep } = gated({ starts: [opening.promise], stops: [Promise.resolve(), Promise.reject(closeError)] });
    const starting = dep.start();
    await dep.stop();

    opening.resolve();

    await expect(starting).rejects.toMatchObject({ message: expect.stringContaining('stopped while it was starting'), cause: closeError });
    expect(dep.status).toBe('stopped');
  });

  it('resolves when a newer start is running, and leaves that one alone', async () => {
    const opening = deferred();
    const { dep, log } = gated({ starts: [opening.promise] });
    const overtaken = dep.start();
    await dep.stop();
    await dep.start();
    await dep.pause?.();

    opening.resolve();
    await overtaken;

    expect(log).not.toContain('stop 2');
    expect(dep.status).toBe('paused');
  });

  it('resolves while a newer start is in progress, whose outcome sets the status', async () => {
    const first = deferred();
    const second = deferred();
    const { dep, log } = gated({ starts: [first.promise, second.promise] });
    const overtaken = dep.start();
    await dep.stop();
    const newer = dep.start();

    first.resolve();
    await overtaken;
    expect(dep.status).toBe('starting');

    second.resolve();
    await newer;
    expect(log).not.toContain('stop 2');
    expect(dep.status).toBe('running');
  });

  it('rejects with its own error when it fails, and leaves a newer start running', async () => {
    const opening = deferred();
    const { dep } = gated({ starts: [opening.promise] });
    const overtaken = dep.start();
    await dep.stop();
    await dep.start();

    opening.reject(new Error('db is down'));

    await expect(overtaken).rejects.toThrow('db is down');
    expect(dep.status).toBe('running');
  });

  it('runs on what it opens after a newer start has failed', async () => {
    const first = deferred();
    const { dep, log } = gated({ starts: [first.promise, Promise.reject(new Error('db is down'))] });
    const overtaken = dep.start();
    await dep.stop();
    await expect(dep.start()).rejects.toThrow('db is down');
    expect(dep.status).toBe('error');

    first.resolve();
    await overtaken;

    expect(log).not.toContain('stop 2');
    expect(dep.status).toBe('running');
  });

  it('leaves the close to a stop that came after it had opened', async () => {
    const opening = deferred();
    const closing = deferred();
    const { dep, log } = gated({ starts: [opening.promise], stops: [closing.promise] });
    const overtaken = expect(dep.start()).rejects.toThrow('stopped while it was starting');
    const stopping = dep.stop();
    opening.resolve();
    await vi.waitFor(() => expect(log).toContain('opened 1'));
    const waiting = expect(dep.start()).rejects.toThrow('stopped while it was starting');
    await dep.stop();

    closing.resolve();
    await Promise.all([stopping, overtaken, waiting]);

    expect(log).not.toContain('start 2');
    expect(log).not.toContain('stop 3');
    expect(dep.status).toBe('stopped');
  });

  it('closes nothing when a newer start comes while the close waits for the stop', async () => {
    const opening = deferred();
    const closing = deferred();
    const { dep, log } = gated({ starts: [opening.promise], stops: [closing.promise] });
    const overtaken = dep.start();
    const stopping = dep.stop();
    opening.resolve();
    await vi.waitFor(() => expect(log).toContain('opened 1'));
    await Promise.resolve();
    const newer = dep.start();

    closing.resolve();
    await Promise.all([stopping, overtaken, newer]);

    expect(log).toEqual(['start 1', 'stop 1', 'opened 1', 'closed 1', 'start 2', 'opened 2']);
    expect(dep.status).toBe('running');
  });

  it('closes what two overtaken starts opened with one close', async () => {
    const opening = deferred();
    const closing = deferred();
    const { dep, log } = gated({ starts: [opening.promise, opening.promise], stops: [Promise.resolve(), closing.promise] });
    const first = expect(dep.start()).rejects.toThrow('stopped while it was starting');
    await dep.stop();
    const second = expect(dep.start()).rejects.toThrow('stopped while it was starting');
    await vi.waitFor(() => expect(log).toContain('start 2'));
    const stopping = dep.stop();
    opening.resolve();
    await vi.waitFor(() => expect(log).toContain('opened 2'));

    closing.resolve();
    await Promise.all([stopping, first, second]);

    expect(log.slice(-3)).toEqual(['closed 2', 'stop 3', 'closed 3']);
  });

  it('stays open after two restarts that overlap in their stop', async () => {
    const flushing = deferred();
    let handle = { isOpen: false };
    const dep = createDependency({
      name: 'db',
      onStart: () => { handle = { isOpen: true }; },
      async onStop() {
        await flushing.promise;
        handle.isOpen = false;
      },
    });
    await dep.start();
    const restart = async (): Promise<void> => {
      await dep.stop();
      await dep.start();
    };

    const restarts = Promise.allSettled([restart(), restart()]);
    await vi.waitFor(() => expect(dep.status).toBe('starting'));
    flushing.resolve();
    const outcomes = await restarts;

    expect(outcomes).toContainEqual({ status: 'fulfilled', value: undefined });
    expect(dep.status).toBe('running');
    expect(handle.isOpen).toBe(true);
  });

  it('lets a start that comes during a stop wait for it', async () => {
    const closing = deferred();
    const { dep, log } = gated({ stops: [closing.promise] });
    await dep.start();
    const stopping = dep.stop();

    const next = dep.start();
    await Promise.resolve();
    expect(log).not.toContain('start 2');
    expect(dep.status).toBe('starting');
    closing.resolve();
    await Promise.all([stopping, next]);

    expect(log.slice(-3)).toEqual(['closed 1', 'start 2', 'opened 2']);
    expect(dep.status).toBe('running');
  });

  it('rejects a start that opened nothing when the newer one has failed', async () => {
    const closing = deferred();
    const { dep, log } = gated({ starts: [Promise.resolve(), Promise.reject(new Error('db is down'))], stops: [closing.promise] });
    await dep.start();
    const stopping = dep.stop();
    const waiting = expect(dep.start()).rejects.toThrow('stopped while it was starting');
    await dep.stop();
    await expect(dep.start()).rejects.toThrow('db is down');

    closing.resolve();
    await Promise.all([stopping, waiting]);

    expect(log).not.toContain('start 3');
    expect(dep.status).toBe('error');
  });

  it('lets a start that comes during the late close wait for it', async () => {
    const opening = deferred();
    const lateClose = deferred();
    const { dep, log } = gated({ starts: [opening.promise], stops: [Promise.resolve(), lateClose.promise] });
    const overtaken = dep.start();
    overtaken.catch(() => undefined);
    await dep.stop();
    opening.resolve();
    await vi.waitFor(() => expect(log).toContain('stop 2'));

    const next = dep.start();
    expect(dep.status).toBe('starting');
    lateClose.resolve();
    await next;

    expect(log.slice(-4)).toEqual(['stop 2', 'closed 2', 'start 2', 'opened 2']);
    expect(dep.status).toBe('running');
  });

  it('opens nothing when a stop comes while a start waits for the late close', async () => {
    const opening = deferred();
    const lateClose = deferred();
    const { dep, log } = gated({ starts: [opening.promise], stops: [Promise.resolve(), lateClose.promise] });
    const overtaken = dep.start();
    overtaken.catch(() => undefined);
    await dep.stop();
    opening.resolve();
    await vi.waitFor(() => expect(log).toContain('stop 2'));
    const next = dep.start();
    next.catch(() => undefined);

    await dep.stop();
    lateClose.resolve();

    await expect(next).rejects.toThrow('stopped while it was starting');
    expect(log).not.toContain('start 2');
    expect(log).not.toContain('stop 4');
    expect(dep.status).toBe('stopped');
  });

  describe('when a close hangs', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('starts after 10 seconds, though the late close has not settled', async () => {
      const { dep, log } = gated({ stops: [Promise.resolve(), deferred().promise], starts: [Promise.resolve()] });
      const overtaken = dep.start();
      overtaken.catch(() => undefined);
      await dep.stop();
      await vi.waitFor(() => expect(log).toContain('stop 2'));

      const next = dep.start();
      await vi.advanceTimersByTimeAsync(9_999);
      expect(log).not.toContain('start 2');
      await vi.advanceTimersByTimeAsync(1);
      await next;

      expect(dep.status).toBe('running');
    });

    it('closes what opened late after 10 seconds, though the stop has not settled', async () => {
      const opening = deferred();
      const { dep, log } = gated({ starts: [opening.promise], stops: [deferred().promise] });
      const overtaken = dep.start();
      const outcome = expect(overtaken).rejects.toThrow('stopped while it was starting');
      void dep.stop();
      opening.resolve();

      await vi.advanceTimersByTimeAsync(9_999);
      expect(log).not.toContain('stop 2');
      await vi.advanceTimersByTimeAsync(1);
      await outcome;

      expect(log.slice(-2)).toEqual(['stop 2', 'closed 2']);
    });

    it('rejects the overtaken start after 10 seconds, though its own close has not settled', async () => {
      const { dep, log } = gated({ stops: [Promise.resolve(), deferred().promise] });
      const outcome = expect(dep.start()).rejects.toThrow('stopped while it was starting');
      await dep.stop();
      await vi.waitFor(() => expect(log).toContain('stop 2'));

      await vi.advanceTimersByTimeAsync(10_000);

      await outcome;
      expect(dep.status).toBe('stopped');
    });

    it('reads error once a close that a start gave up on settles, and can start again', async () => {
      const closing = deferred();
      const { dep } = gated({ stops: [closing.promise] });
      await dep.start();
      const stopping = dep.stop();
      const next = dep.start();
      await vi.advanceTimersByTimeAsync(10_000);
      await next;
      expect(dep.status).toBe('running');

      closing.resolve();
      await stopping;
      expect(dep.status).toBe('error');

      await dep.start();
      expect(dep.status).toBe('running');
    });

    it('reads error too once a late close that a start gave up on settles', async () => {
      const lateClose = deferred();
      const { dep, log } = gated({ stops: [Promise.resolve(), lateClose.promise] });
      dep.start().catch(() => undefined);
      await dep.stop();
      await vi.waitFor(() => expect(log).toContain('stop 2'));
      const next = dep.start();
      await vi.advanceTimersByTimeAsync(10_000);
      await next;

      lateClose.resolve();
      await vi.waitFor(() => expect(log).toContain('closed 2'));

      expect(dep.status).toBe('error');
    });
  });
});

// ---------------------------------------------------------------------------
// check and required
// ---------------------------------------------------------------------------

describe('createDependency — check', () => {
  it('has no check when none is given', () => {
    const dep = createDependency({ name: 'test' });

    expect(dep.check).toBeUndefined();
    expect('check' in dep).toBe(false);
  });

  it('passes the signal to the given check and resolves with it', async () => {
    const check = vi.fn<(signal: AbortSignal) => Promise<void>>(async () => {});
    const dep = createDependency({ name: 'test', check });
    const controller = new AbortController();

    await expect(dep.check?.(controller.signal)).resolves.toBeUndefined();

    expect(check).toHaveBeenCalledTimes(1);
    expect(check.mock.calls[0]?.[0]).toBe(controller.signal);
  });

  it('rejects with the check\'s own error, leaving status as it was', async () => {
    const fault = new Error('ECONNREFUSED');
    const dep = createDependency({
      name: 'test',
      check: () => Promise.reject(fault),
    });
    await dep.start();

    await expect(dep.check?.(new AbortController().signal)).rejects.toBe(fault);
    expect(dep.status).toBe('running');
  });

  it('never runs the check on its own through the lifecycle', async () => {
    const check = vi.fn<(signal: AbortSignal) => Promise<void>>(async () => {});
    const dep = createDependency({ name: 'test', check });

    await dep.start();
    await dep.pause?.();
    await dep.resume?.();
    await dep.stop();

    expect(check).not.toHaveBeenCalled();
  });

  it('carries the check on a typed dependency too', async () => {
    const check = vi.fn<(signal: AbortSignal) => Promise<void>>(async () => {});
    const dep = createDependency({ name: 'db', client: { id: 'stub-1' }, check });

    await dep.check?.(new AbortController().signal);

    expect(check).toHaveBeenCalledTimes(1);
    expect(dep.client).toEqual({ id: 'stub-1' });
  });
});

describe('createDependency — required', () => {
  it('leaves required unset when none is given', () => {
    expect(createDependency({ name: 'test' }).required).toBeUndefined();
  });

  it.each([true, false])('carries required: %s', (required) => {
    expect(createDependency({ name: 'test', required }).required).toBe(required);
  });

  it('is read-only on the returned object', () => {
    const dep = createDependency({ name: 'test', required: true });

    expect(() => {
      // @ts-expect-error -- required is read-only on Dependency
      dep.required = false;
    }).toThrow(TypeError);
    expect(dep.required).toBe(true);
  });
});
