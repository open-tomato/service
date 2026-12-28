import type { HealthReport } from '@open-tomato/service';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { restoreEnv, stubEnv } from '../../tests/stub-env';

/** What the fake postgres.js driver saw and how it answers, shared across module copies. */
const driver = vi.hoisted(() => ({
  /** Pools opened. */
  connects: 0,
  /** Pools ended. */
  ends: 0,
  /** Failures to hand out, one per `select 1`, before it answers. */
  failures: [] as Error[],
  /** Every log line written, as JSON text. */
  lines: [] as string[],
}));

// postgres.js, faked: `select 1` fails while `driver.failures` has an entry, then answers a row.
vi.mock('postgres', () => ({
  default: () => {
    driver.connects += 1;
    const unsafe = () => {
      const failure = driver.failures.shift();
      const pending = failure === undefined
        ? Promise.resolve([{ '?column?': 1 }])
        : Promise.reject(failure);
      return Object.assign(pending, { values: () => pending, signal: () => pending });
    };
    return {
      options: { parsers: {}, serializers: {} },
      unsafe,
      reserve: () => ({ signal: async () => ({ unsafe, release: () => undefined }) }),
      end: async () => {
        driver.ends += 1;
      },
    };
  },
}));

// The logger, writing to `driver.lines` instead of stdout.
vi.mock('../../src/service/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/service/logger')>();
  return {
    ...actual,
    createServiceLogger: (options: Parameters<typeof actual.createServiceLogger>[0] = {}) => actual.createServiceLogger({
      ...options,
      stream: { write: (line: string) => driver.lines.push(line) },
    }),
  };
});

/** The key the holder lives under. */
const KEY = Symbol.for('open-tomato.next-hello.runtime');

/** A driver failure that carries an address in its message, as a refused connection does. */
function refused(): Error {
  return Object.assign(new Error('connect ECONNREFUSED 203.0.113.9:5432'), { code: 'ECONNREFUSED' });
}

/** The health or the ready route's answer, read. */
async function readHealth(route: { GET(): Response | Promise<Response> }): Promise<{ status: number; body: HealthReport }> {
  const response = await route.GET();
  return { status: response.status, body: await response.json() as HealthReport };
}

beforeEach(() => {
  driver.connects = 0;
  driver.ends = 0;
  driver.failures.length = 0;
  driver.lines.length = 0;
  Reflect.deleteProperty(globalThis, KEY);
  vi.resetModules();
  stubEnv('DATABASE_URL', 'postgres://fake-user:fake-password-abcd@example.com:5432/hello');
  stubEnv('QUOTES_URL', 'https://quotes.example.com');
  stubEnv('START_MODE', 'lazy');
  stubEnv('LOG_LEVEL', 'info');
});

afterEach(async () => {
  const held = (globalThis as Record<symbol, { runtime?: { stop(): Promise<unknown> } } | undefined>)[KEY];
  await held?.runtime?.stop();
  Reflect.deleteProperty(globalThis, KEY);
  restoreEnv();
});

describe('the holder, the health route and the Postgres dependency together', () => {
  it('rolls a failed start back, answers 503, and starts again on a later request', async () => {
    driver.failures.push(refused());
    const holder = await import('../../src/service/runtime');
    const route = await import('./route');

    const before = await readHealth(route);
    await expect(holder.ensureStarted()).rejects.toMatchObject({ name: 'PostgresStartError', code: 'ECONNREFUSED' });
    const failed = await readHealth(route);
    const poolsAfterFailure = driver.connects;
    const endsAfterFailure = driver.ends;
    await holder.ensureStarted();
    const running = await readHealth(route);

    expect(before).toEqual({ status: 200, body: { status: 'degraded', ready: true, dependencies: { postgres: 'stopped', quotes: 'running' } } });
    expect(failed.status).toBe(503);
    expect(failed.body.status).toBe('error');
    expect(failed.body.dependencies.postgres).toBe('error');
    // The failed start's pool was ended, and the later start opened a new one.
    expect(poolsAfterFailure).toBe(1);
    expect(endsAfterFailure).toBe(1);
    expect(driver.connects).toBe(2);
    expect(running.status).toBe(200);
    expect(running.body.status).toBe('ok');
    expect(running.body.dependencies.postgres).toBe('running');
    expect(holder.getRuntime().deps.postgres.client.db).toBeDefined();
  });

  it('comes up unready when an eager start fails at boot, and turns ready on a later ready poll', async () => {
    stubEnv('NEXT_RUNTIME', 'nodejs');
    stubEnv('START_MODE', 'eager');
    driver.failures.push(refused());
    const { register } = await import('../../instrumentation');
    const health = await import('./route');
    const ready = await import('./ready/route');

    await register();
    const booted = await readHealth(health);
    const recovered = await readHealth(ready);

    expect(booted.status).toBe(503);
    expect(booted.body).toEqual({ status: 'error', ready: false, dependencies: { postgres: 'error', quotes: 'running' } });
    expect(recovered.status).toBe(200);
    expect(recovered.body).toEqual({ status: 'ok', ready: true, dependencies: { postgres: 'running', quotes: 'running' } });
    expect(driver.lines.join('\n')).toContain('eager start failed; serving unready until a retry succeeds');
    expect(driver.lines.join('\n')).not.toContain('203.0.113.9');
  });

  it('turns unready when the database goes down after the start, while /health still answers ok', async () => {
    const holder = await import('../../src/service/runtime');
    const health = await import('./route');
    const ready = await import('./ready/route');
    await holder.ensureStarted();

    driver.failures.push(refused());
    const down = await readHealth(ready);
    const plain = await readHealth(health);

    expect(down).toEqual({
      status: 503,
      body: { status: 'error', ready: false, dependencies: { postgres: 'error', quotes: 'running' } },
    });
    expect(plain).toEqual({
      status: 200,
      body: { status: 'ok', ready: true, dependencies: { postgres: 'running', quotes: 'running' } },
    });
    // The check never stops the pool: the dependency is still running for the requests in flight.
    expect(driver.ends).toBe(0);
    expect(driver.lines.join('\n')).toContain('postgres check failed: ECONNREFUSED');
    expect(driver.lines.join('\n')).not.toContain('203.0.113.9');
  });

  it('never logs the driver address or the connection string of a failed start', async () => {
    driver.failures.push(refused());
    const holder = await import('../../src/service/runtime');

    await expect(holder.ensureStarted()).rejects.toThrow('postgres failed to start: ECONNREFUSED');

    const logged = driver.lines.join('\n');
    expect(logged).toContain('ECONNREFUSED');
    expect(logged).not.toContain('203.0.113.9');
    expect(logged).not.toContain('fake-password-abcd');
  });
});
