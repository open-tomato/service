import type { ServiceIdentity } from '@open-tomato/service';
import type { Sql } from 'postgres';

import { createRuntime } from '@open-tomato/service';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ListGreetingsResponseSchema } from '../../../src/api/contracts/greetings.js';
import { createServiceLogger } from '../../../src/service/logger.js';
import { createPostgresDependency } from '../../../src/service/postgres.js';

import { dynamic, GET } from './route.js';

/** The query the route runs, as drizzle writes it. */
const LIST_QUERY = 'select "id", "message" from "greetings" order by "greetings"."id" asc';

/** The address a fake driver error carries in its message, which no answer may show. */
const ADDRESS = 'db.example.com:5432';

/** pino's `warn` level: the route reports nothing at or above it on a success. */
const WARN_LEVEL = 40;

/** The identity the faked holder answers. */
const IDENTITY: ServiceIdentity = { version: '1.2.3', instanceId: 'instance-a' };

/** What the fake pool answers a query with: value arrays for a select, or a rejection. */
type Answer = (query: string) => Promise<unknown[]>;

/** The faked holder's state, and every log line its logger wrote, parsed. */
const held = vi.hoisted(() => ({
  runtime: undefined as unknown as { ensureStarted(): Promise<void> },
  lines: [] as Record<string, unknown>[],
}));

vi.mock('../../../src/service/runtime.js', () => ({
  getRuntime: () => held.runtime,
  getIdentity: async () => IDENTITY,
  ensureStarted: () => held.runtime.ensureStarted(),
}));

/** The example's logger, capturing its lines into {@link held}. */
const logger = createServiceLogger({
  stream: { write: (line: string) => held.lines.push(JSON.parse(line) as Record<string, unknown>) },
});

/** Every query text the fake pool ran, in order, and how many pools were opened. */
let queries: string[];
let connects: number;

/**
 * A fake postgres.js pool over `answer`: `select 1` on start succeeds unless
 * `answer` rejects it, and every other query is `answer`'s.
 */
function fakePool(answer: Answer): Sql {
  connects += 1;
  const unsafe = (query: string) => {
    queries.push(query);
    const pending = answer(query);
    // postgres.js answers a pending query, which drizzle awaits as rows or reads `.values()` from.
    return Object.assign(pending, { values: () => pending });
  };
  return { options: { parsers: {}, serializers: {} }, unsafe, end: async () => {} } as unknown as Sql;
}

/** Answers `select 1` as a record, and the list query with `rows`. */
function rowsOf(...rows: unknown[][]): Answer {
  return async (query) => query === 'select 1'
    ? [{ '?column?': 1 }]
    : rows;
}

/** A postgres.js connection error, its address in the message as the driver writes it. */
function connectionRefused(): Error {
  return Object.assign(new Error(`connect ECONNREFUSED ${ADDRESS}`), { code: 'ECONNREFUSED' });
}

/** Installs a runtime whose Postgres dependency opens a fake pool over `answer` on each start. */
function useRuntime(answer: Answer): void {
  held.runtime = createRuntime({
    serviceId: 'next-hello',
    dependencies: {
      postgres: createPostgresDependency({
        databaseUrl: 'postgres://fake-user:fake-password-abcd@example.com:5432/hello',
        logger,
        connect: () => fakePool(answer),
      }),
    },
    clients: {},
    logger,
    stopTimeoutMs: 1_000,
  });
}

/** A request to `GET /api/greetings`, with the trace id `trace-abcd`. */
function request(): Request {
  return new Request('https://app.example.com/api/greetings', { headers: { 'x-request-id': 'trace-abcd' } });
}

/** The route's answer, read: its status and its parsed body. */
async function list(): Promise<{ status: number; body: unknown }> {
  const response = await GET(request());
  return { status: response.status, body: await response.json() };
}

beforeEach(() => {
  queries = [];
  connects = 0;
  held.lines.length = 0;
});

describe('GET /api/greetings', () => {
  it('answers every greeting by ascending id in the success envelope', async () => {
    useRuntime(rowsOf([1, 'Hello, world!'], [2, 'Hola']));

    const { status, body } = await list();

    expect(status).toBe(200);
    expect(body).toEqual({
      success: true,
      data: [{ id: 1, message: 'Hello, world!' }, { id: 2, message: 'Hola' }],
    });
    expect(queries.at(-1)).toBe(LIST_QUERY);
    expect(held.lines.filter((line) => Number(line['level']) >= WARN_LEVEL)).toEqual([]);
  });

  it('answers data the contract accepts', async () => {
    useRuntime(rowsOf([1, 'Hello, world!']));

    const { body } = await list();

    expect(ListGreetingsResponseSchema.safeParse((body as { data: unknown }).data).success).toBe(true);
  });

  it('answers an empty list when the table holds no row', async () => {
    useRuntime(rowsOf());

    const { status, body } = await list();

    expect(status).toBe(200);
    expect(body).toEqual({ success: true, data: [] });
  });

  it('starts Postgres on the first request, and only on the first', async () => {
    useRuntime(rowsOf([1, 'Hello, world!']));

    await list();
    await list();

    expect(connects).toBe(1);
    expect(queries).toEqual(['select 1', LIST_QUERY, LIST_QUERY]);
  });

  it('answers a failed start with a generic 500, then serves once a later start runs', async () => {
    let refuse = true;
    useRuntime(async (query) => {
      if (refuse) throw connectionRefused();
      return rowsOf([1, 'Hello, world!'])(query);
    });

    const failed = await list();
    refuse = false;
    const served = await list();

    expect(failed.status).toBe(500);
    expect(failed.body).toEqual({
      success: false,
      error: { name: 'Error', message: 'An unexpected error occurred' },
    });
    expect(JSON.stringify(failed.body)).not.toContain('example.com');
    expect(served).toEqual({ status: 200, body: { success: true, data: [{ id: 1, message: 'Hello, world!' }] } });
    expect(connects).toBe(2);
  });

  it('answers a query error with a generic 500 and reports it once, by trace id', async () => {
    useRuntime(async (query) => {
      if (query === 'select 1') return [{ '?column?': 1 }];
      throw connectionRefused();
    });

    const { status, body } = await list();
    const errorLines = held.lines.filter((line) => line['traceId'] === 'trace-abcd');

    expect(status).toBe(500);
    expect(body).toEqual({ success: false, error: { name: 'Error', message: 'An unexpected error occurred' } });
    expect(JSON.stringify(body)).not.toContain('example.com');
    expect(errorLines).toHaveLength(1);
    expect(errorLines[0]).toMatchObject({ level: 50, status: 500, code: 'INTERNAL_ERROR' });
  });

  it('answers a row off the contract with a generic 500, not the 422 a ZodError would get', async () => {
    useRuntime(rowsOf([0, 'Hello, world!']));

    const { status, body } = await list();

    expect(status).toBe(500);
    expect(body).toEqual({ success: false, error: { name: 'Error', message: 'An unexpected error occurred' } });
  });

  it('opts out of static rendering, so no build queries the table', () => {
    expect(dynamic).toBe('force-dynamic');
  });
});
