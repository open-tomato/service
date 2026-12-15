import type { ConnectPostgres } from './postgres.js';
import type { Sql } from 'postgres';

import { createDependency, createRuntime } from '@open-tomato/service';
import { describe, expect, it, vi } from 'vitest';

import { greetings } from '../db/schema.js';

import { createServiceLogger } from './logger.js';
import {
  connectPostgres,
  createPostgresDependency,
  faultCode,
  POOL_END_TIMEOUT_SECONDS,
  POSTGRES_DEPENDENCY,
  PostgresStartError,
  UNKNOWN_FAULT,
} from './postgres.js';

const DATABASE_URL = 'postgres://fake-user:fake-password-abcd@example.com:5432/hello';

/** The address postgres.js puts in a connection error's message, as `host:port`. */
const ADDRESS = 'example.com:5432';

interface FakeDriver {
  /** The fake pool, as drizzle and the dependency see it. */
  readonly sql: Sql;
  /** Every query text the pool was asked to run, in order. */
  readonly queries: string[];
  /** The pool's `end` calls. */
  readonly end: ReturnType<typeof vi.fn<(options?: { timeout?: number }) => Promise<void>>>;
}

/**
 * A fake postgres.js pool: the surface drizzle reads (`options.parsers`,
 * `options.serializers`, `unsafe`) and `end`. `unsafe` answers `rows`, or
 * rejects with `failure` when one is given; a select reads `rows` as value
 * arrays, `select 1` as records.
 */
function fakeDriver(failure?: unknown, rows: unknown[] = [{ '?column?': 1 }]): FakeDriver {
  const queries: string[] = [];
  const end = vi.fn<(options?: { timeout?: number }) => Promise<void>>(async () => {});
  const unsafe = (query: string) => {
    queries.push(query);
    const pending = failure === undefined
      ? Promise.resolve(rows)
      : Promise.reject(failure);
    // postgres.js answers a pending query, which drizzle awaits as rows or reads `.values()` from.
    return Object.assign(pending, { values: () => pending });
  };
  const sql = { options: { parsers: {}, serializers: {} }, unsafe, end } as unknown as Sql;
  return { sql, queries, end };
}

/** A connect that hands out `drivers` in order, one per start. */
function connectTo(...drivers: FakeDriver[]): ReturnType<typeof vi.fn<ConnectPostgres>> {
  const queue = [...drivers];
  return vi.fn<ConnectPostgres>(() => {
    const next = queue.shift();
    if (next === undefined) throw new Error('no fake driver left');
    return next.sql;
  });
}

/** A connection error shaped as postgres.js builds one: the address in the message and its own keys. */
function connectionRefused(): Error {
  return Object.assign(new Error(`write ECONNREFUSED ${ADDRESS}`), {
    code: 'ECONNREFUSED',
    errno: 'ECONNREFUSED',
    address: 'example.com',
    port: 5432,
  });
}

function captureLogger(): { logger: ReturnType<typeof createServiceLogger>; lines: string[] } {
  const lines: string[] = [];
  const logger = createServiceLogger({ stream: { write: (line: string) => lines.push(line) }, level: 'debug' });
  return { logger, lines };
}

describe('faultCode', () => {
  it('reads the driver code on the error itself', () => {
    expect(faultCode(connectionRefused())).toBe('ECONNREFUSED');
  });

  it('follows the cause of a wrapping error that has no code', () => {
    const driver = Object.assign(new Error('password authentication failed'), { code: '28P01' });
    expect(faultCode(new Error('Failed query', { cause: driver }))).toBe('28P01');
  });

  it('answers unknown for a codeless error, a non-object and a cause cycle', () => {
    const cyclic: { cause?: unknown } = {};
    cyclic.cause = cyclic;

    expect(faultCode(new Error('no code'))).toBe(UNKNOWN_FAULT);
    expect(faultCode('a string')).toBe(UNKNOWN_FAULT);
    expect(faultCode({ code: '' })).toBe(UNKNOWN_FAULT);
    expect(faultCode(cyclic)).toBe(UNKNOWN_FAULT);
  });
});

describe('connectPostgres', () => {
  it('opens a pool without connecting and sends its notices to the logger by code', async () => {
    const { logger, lines } = captureLogger();
    const pool = connectPostgres(DATABASE_URL, logger);
    // postgres.js keeps the handler on its parsed options, which its types leave out.
    const { onnotice } = pool.options as unknown as { onnotice: (notice: Record<string, string>) => void };

    onnotice({ code: '42P06', message: `schema "drizzle" already exists on ${ADDRESS}` });
    await pool.end({ timeout: 0 });

    expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual([
      expect.objectContaining({ level: 20, code: '42P06', msg: 'postgres notice' }),
    ]);
    expect(lines.join('')).not.toContain('example.com');
  });
});

describe('createPostgresDependency', () => {
  it('runs select 1 through drizzle on start and exposes the database once running', async () => {
    const driver = fakeDriver();
    const connect = connectTo(driver);
    const { logger } = captureLogger();
    const dependency = createPostgresDependency({ databaseUrl: DATABASE_URL, logger, connect });

    await dependency.start();

    expect(dependency.name).toBe(POSTGRES_DEPENDENCY);
    expect(dependency.status).toBe('running');
    expect(connect).toHaveBeenCalledWith(DATABASE_URL, logger);
    expect(driver.queries).toEqual(['select 1']);
    expect(dependency.client.db.$client).toBe(driver.sql);
  });

  it('queries the pool through the database it exposes', async () => {
    const driver = fakeDriver(undefined, [[1, 'hello']]);
    const { logger } = captureLogger();
    const dependency = createPostgresDependency({ databaseUrl: DATABASE_URL, logger, connect: connectTo(driver) });
    await dependency.start();

    const rows = await dependency.client.db.select().from(greetings);

    expect(rows).toEqual([{ id: 1, message: 'hello' }]);
    expect(driver.queries.at(-1)).toBe('select "id", "message" from "greetings"');
  });

  it('refuses the database before the first start, the control for the running case', () => {
    const { logger } = captureLogger();
    const dependency = createPostgresDependency({ databaseUrl: DATABASE_URL, logger, connect: connectTo() });

    expect(() => dependency.client.db).toThrow('postgres is not running');
  });

  it('ends the pool on stop, within the timeout, and refuses the database after', async () => {
    const driver = fakeDriver();
    const { logger } = captureLogger();
    const dependency = createPostgresDependency({ databaseUrl: DATABASE_URL, logger, connect: connectTo(driver) });
    await dependency.start();

    await dependency.stop();

    expect(dependency.status).toBe('stopped');
    expect(driver.end.mock.calls).toEqual([[{ timeout: POOL_END_TIMEOUT_SECONDS }]]);
    expect(() => dependency.client.db).toThrow('postgres is not running');
  });

  it('opens a fresh pool on a start after a stop', async () => {
    const first = fakeDriver();
    const second = fakeDriver();
    const { logger } = captureLogger();
    const dependency = createPostgresDependency({ databaseUrl: DATABASE_URL, logger, connect: connectTo(first, second) });

    await dependency.start();
    await dependency.stop();
    await dependency.start();

    expect(dependency.client.db.$client).toBe(second.sql);
    expect(second.queries).toEqual(['select 1']);
    expect(second.end).not.toHaveBeenCalled();
  });

  it('throws the fault code alone on a failed start, ends that pool, and starts again on a fresh one', async () => {
    const failing = fakeDriver(connectionRefused());
    const healthy = fakeDriver();
    const { logger } = captureLogger();
    const dependency = createPostgresDependency({ databaseUrl: DATABASE_URL, logger, connect: connectTo(failing, healthy) });

    const failure = await dependency.start().catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(PostgresStartError);
    expect(failure).toMatchObject({ code: 'ECONNREFUSED', message: 'postgres failed to start: ECONNREFUSED' });
    expect((failure as Error).cause).toBeUndefined();
    expect(dependency.status).toBe('error');
    expect(failing.end.mock.calls).toEqual([[{ timeout: 0 }]]);

    await dependency.start();

    expect(dependency.status).toBe('running');
    expect(dependency.client.db.$client).toBe(healthy.sql);
  });

  it('keeps the start fault code when ending the failed pool also fails', async () => {
    const failing = fakeDriver(connectionRefused());
    failing.end.mockRejectedValueOnce(Object.assign(new Error(`write CONNECTION_ENDED ${ADDRESS}`), { code: 'CONNECTION_ENDED' }));
    const { logger, lines } = captureLogger();
    const dependency = createPostgresDependency({ databaseUrl: DATABASE_URL, logger, connect: connectTo(failing) });

    await expect(dependency.start()).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual([
      expect.objectContaining({ level: 40, code: 'CONNECTION_ENDED', msg: 'postgres pool failed to end' }),
    ]);
    expect(lines.join('')).not.toContain('example.com');
  });

  it('turns a throwing connect into a start error by code', async () => {
    const { logger } = captureLogger();
    const connect = vi.fn<ConnectPostgres>(() => {
      throw Object.assign(new TypeError('Invalid URL'), { code: 'ERR_INVALID_URL', input: DATABASE_URL });
    });
    const dependency = createPostgresDependency({ databaseUrl: DATABASE_URL, logger, connect });

    await expect(dependency.start()).rejects.toMatchObject({ name: 'PostgresStartError', code: 'ERR_INVALID_URL' });
  });
});

describe('a failed start through the runtime', () => {
  it('logs the fault code and never the driver message or address', async () => {
    const { logger, lines } = captureLogger();
    const dependency = createPostgresDependency({
      databaseUrl: DATABASE_URL,
      logger,
      connect: connectTo(fakeDriver(connectionRefused())),
    });
    const runtime = createRuntime({ serviceId: 'next-hello', dependencies: { postgres: dependency }, logger });

    await expect(runtime.ensureStarted()).rejects.toBeInstanceOf(PostgresStartError);

    const failed = lines.map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((record) => record['msg'] === 'dependency failed to start; rolling back');
    expect(failed).toMatchObject({ dependency: POSTGRES_DEPENDENCY, err: { code: 'ECONNREFUSED' } });
    expect(lines.join('')).not.toContain('example.com');
    expect(lines.join('')).not.toContain('fake-password');
  });

  it('would have shown the address had the driver error reached the log, the control for the case above', async () => {
    const { logger, lines } = captureLogger();
    const raw = createDependency({
      name: 'raw',
      onStart: () => {
        throw connectionRefused();
      },
    });
    const runtime = createRuntime({ serviceId: 'next-hello', dependencies: { raw }, logger });

    await expect(runtime.ensureStarted()).rejects.toThrow('ECONNREFUSED');

    expect(lines.join('')).toContain(ADDRESS);
  });
});
