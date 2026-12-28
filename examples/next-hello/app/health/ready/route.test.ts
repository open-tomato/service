import type { HealthReport } from '@open-tomato/service';

import { createDependency, createHttpClient, createRuntime } from '@open-tomato/service';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createServiceLogger } from '../../../src/service/logger';

import { dynamic, GET } from './route';

/** The fake Postgres start and check: what each call does, set per test. */
const postgres = vi.hoisted(() => ({
  start: vi.fn<() => Promise<void>>(),
  check: vi.fn<() => Promise<void>>(),
}));

/** The example's logger, writing nowhere, so a failed start or check prints nothing. */
const silent = createServiceLogger({ stream: { write: () => true } });

/** A runtime with one checked `postgres` dependency, whose checks are never served from the cache. */
function createFakeRuntime() {
  return createRuntime({
    serviceId: 'next-hello',
    dependencies: {
      postgres: createDependency({ name: 'postgres', onStart: postgres.start, check: postgres.check }),
    },
    clients: {},
    logger: silent,
    stopTimeoutMs: 1_000,
    health: { checkCacheMs: 0 },
  });
}

/** The runtime the holder answers; a fresh one per test. */
const held = vi.hoisted(() => ({ runtime: undefined as unknown }));

vi.mock('../../../src/service/runtime', () => ({
  getRuntime: () => held.runtime,
}));

/** The route's answer, read: its status, its `Cache-Control` and its body. */
async function readReady(): Promise<{ status: number; cacheControl: string | null; body: HealthReport }> {
  const response = await GET();
  return {
    status: response.status,
    cacheControl: response.headers.get('cache-control'),
    body: await response.json() as HealthReport,
  };
}

let runtime: ReturnType<typeof createFakeRuntime>;

beforeEach(() => {
  postgres.start.mockReset();
  postgres.start.mockResolvedValue(undefined);
  postgres.check.mockReset();
  postgres.check.mockResolvedValue(undefined);
  runtime = createFakeRuntime();
  held.runtime = runtime;
});

describe('GET /health/ready', () => {
  it('answers 200 before the first start, and starts and checks nothing', async () => {
    const ready = await readReady();

    expect(ready).toEqual({
      status: 200,
      cacheControl: 'no-store',
      body: { status: 'degraded', ready: true, dependencies: { postgres: 'stopped' } },
    });
    expect(postgres.start).not.toHaveBeenCalled();
    expect(postgres.check).not.toHaveBeenCalled();
  });

  it('answers 200 once started, with the check run', async () => {
    await runtime.ensureStarted();

    const ready = await readReady();

    expect(ready).toEqual({
      status: 200,
      cacheControl: 'no-store',
      body: { status: 'ok', ready: true, dependencies: { postgres: 'running' } },
    });
    expect(postgres.check).toHaveBeenCalledTimes(1);
  });

  it('answers 503 while the check fails, then 200 once it passes', async () => {
    await runtime.ensureStarted();
    postgres.check.mockRejectedValueOnce(new Error('fake check failure'));

    const down = await readReady();
    const back = await readReady();

    expect(down).toEqual({
      status: 503,
      cacheControl: 'no-store',
      body: { status: 'error', ready: false, dependencies: { postgres: 'error' } },
    });
    expect(back.status).toBe(200);
    expect(back.body.ready).toBe(true);
  });

  it('retries a failed start, answering 503 until one succeeds', async () => {
    postgres.start.mockRejectedValueOnce(new Error('first')).mockRejectedValueOnce(new Error('second'));
    await expect(runtime.ensureStarted()).rejects.toThrow('first');

    const failed = await readReady();
    const recovered = await readReady();

    expect(failed.status).toBe(503);
    expect(failed.body.ready).toBe(false);
    expect(recovered.status).toBe(200);
    expect(recovered.body).toEqual({ status: 'ok', ready: true, dependencies: { postgres: 'running' } });
    expect(postgres.start).toHaveBeenCalledTimes(3);
  });

  it('answers 503 once the runtime has stopped', async () => {
    await runtime.ensureStarted();
    await runtime.stop();

    const ready = await readReady();

    expect(ready.status).toBe(503);
    expect(ready.body.ready).toBe(false);
  });

  it('answers by `ready`, so a dead client that is not required keeps it 200', async () => {
    const quotes = createHttpClient({ random: async () => 'a quote' }, {
      name: 'quotes',
      check: () => Promise.reject(new Error('peer down')),
    });
    const withPeer = createRuntime({
      serviceId: 'next-hello',
      dependencies: {},
      clients: { quotes },
      logger: silent,
      health: { checkCacheMs: 0 },
    });
    await withPeer.ensureStarted();
    held.runtime = withPeer;

    const ready = await readReady();

    expect(ready.status).toBe(200);
    expect(ready.body).toEqual({ status: 'error', ready: true, dependencies: { quotes: 'error' } });
  });

  it('opts out of static rendering, so no build bakes an answer in', () => {
    expect(dynamic).toBe('force-dynamic');
  });
});
