import type { HealthReport } from '@open-tomato/service';

import { createDependency, createRuntime } from '@open-tomato/service';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createServiceLogger } from '../../src/service/logger';

import { dynamic, GET } from './route';

/** The fake Postgres start: what each call does, set per test. */
const postgresStart = vi.hoisted(() => vi.fn<() => Promise<void>>());

/** The example's logger, writing nowhere, so a failed start prints nothing. */
const silent = createServiceLogger({ stream: { write: () => true } });

/** A runtime with one `postgres` dependency whose start is {@link postgresStart}. */
function createFakeRuntime() {
  return createRuntime({
    serviceId: 'next-hello',
    dependencies: { postgres: createDependency({ name: 'postgres', onStart: postgresStart }) },
    clients: {},
    logger: silent,
    stopTimeoutMs: 1_000,
  });
}

/** The runtime the holder answers; a fresh one per test. */
const held = vi.hoisted(() => ({ runtime: undefined as unknown }));

vi.mock('../../src/service/runtime', () => ({
  getRuntime: () => held.runtime,
}));

/** The route's answer, read: its status, its `Cache-Control` and its body. */
async function readHealth(): Promise<{ status: number; cacheControl: string | null; body: HealthReport }> {
  const response = GET();
  return {
    status: response.status,
    cacheControl: response.headers.get('cache-control'),
    body: await response.json() as HealthReport,
  };
}

let runtime: ReturnType<typeof createFakeRuntime>;

beforeEach(() => {
  postgresStart.mockReset();
  postgresStart.mockResolvedValue(undefined);
  runtime = createFakeRuntime();
  held.runtime = runtime;
});

describe('GET /health', () => {
  it('answers 200 degraded before the first start, and starts nothing', async () => {
    const health = await readHealth();

    expect(health.status).toBe(200);
    expect(health.body).toEqual({ status: 'degraded', ready: true, dependencies: { postgres: 'stopped' } });
    expect(postgresStart).not.toHaveBeenCalled();
    expect(runtime.state).toBe('idle');
  });

  it('answers 503 after a failed Postgres start, then 200 ok once a later start runs it', async () => {
    postgresStart.mockRejectedValueOnce(new Error('fake start failure'));
    await expect(runtime.ensureStarted()).rejects.toThrow('fake start failure');

    const failed = await readHealth();
    await runtime.ensureStarted();
    const running = await readHealth();

    expect(failed.status).toBe(503);
    expect(failed.body).toEqual({ status: 'error', ready: false, dependencies: { postgres: 'error' } });
    expect(running.status).toBe(200);
    expect(running.body).toEqual({ status: 'ok', ready: true, dependencies: { postgres: 'running' } });
    expect(postgresStart).toHaveBeenCalledTimes(2);
  });

  it('answers 503 when Postgres is stopped after the start', async () => {
    await runtime.ensureStarted();
    await runtime.deps.postgres.stop();

    const health = await readHealth();

    expect(health.status).toBe(503);
    expect(health.body).toEqual({ status: 'error', ready: false, dependencies: { postgres: 'stopped' } });
  });

  it('answers with Cache-Control: no-store in every state', async () => {
    const before = await readHealth();
    postgresStart.mockRejectedValueOnce(new Error('fake start failure'));
    await runtime.ensureStarted().catch(() => undefined);
    const failed = await readHealth();
    await runtime.ensureStarted();
    const running = await readHealth();

    expect([before, failed, running].map((health) => health.cacheControl)).toEqual(['no-store', 'no-store', 'no-store']);
  });

  it('reads the holder on each request rather than once at import', async () => {
    const other = createFakeRuntime();
    await other.ensureStarted();
    held.runtime = other;

    const health = await readHealth();

    expect(health.body.status).toBe('ok');
  });

  it('opts out of static rendering, so no build bakes a status in', () => {
    expect(dynamic).toBe('force-dynamic');
  });
});
