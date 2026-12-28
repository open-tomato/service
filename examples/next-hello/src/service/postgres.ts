import type { Logger, TypedDependency } from '@open-tomato/service';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { Sql } from 'postgres';

import { createDependency } from '@open-tomato/service';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';

/** The dependency's name, in health reports and the runtime's log lines. */
export const POSTGRES_DEPENDENCY = 'postgres';

/** The code logged for a failure that carries none of its own. */
export const UNKNOWN_FAULT = 'unknown';

/** Seconds the pool gets on stop to finish its queries before its sockets are closed. */
export const POOL_END_TIMEOUT_SECONDS = 5;

/** How many `cause` links {@link faultCode} follows before it gives up. */
const MAX_CAUSE_DEPTH = 5;

/**
 * The fault code of a failure: postgres.js's `code` (a SQLSTATE, or a
 * socket's code such as `ECONNREFUSED`), or {@link UNKNOWN_FAULT}. drizzle
 * wraps a driver error in its own, which has no code, so the code is read
 * from the first error along the `cause` chain that has one. A driver's
 * message can carry the connection's address, so only the code is logged.
 */
export function faultCode(error: unknown): string {
  let current = error;
  for (let depth = 0; depth <= MAX_CAUSE_DEPTH; depth += 1) {
    if (typeof current !== 'object' || current === null) {
      return UNKNOWN_FAULT;
    }
    const code = 'code' in current
      ? current.code
      : undefined;
    if (typeof code === 'string' && code !== '') {
      return code;
    }
    current = 'cause' in current
      ? current.cause
      : undefined;
  }
  return UNKNOWN_FAULT;
}

/** The drizzle database over one postgres.js pool. */
export type PostgresDatabase = PostgresJsDatabase & { $client: Sql };

/** Opens a postgres.js pool on `databaseUrl`; opening connects nothing until the first query. */
export type ConnectPostgres = (databaseUrl: string, logger: Logger) => Sql;

/** What the Postgres dependency exposes as its `client`. */
export interface PostgresClient {
  /**
   * The drizzle database over the pool the last start opened.
   *
   * @throws Error when the dependency is not running: a route awaits
   *   `ensureStarted()` before it reads this.
   */
  readonly db: PostgresDatabase;
}

/** Options for {@link createPostgresDependency}. */
export interface PostgresDependencyOptions {
  /** The connection string, read from `DATABASE_URL`. */
  readonly databaseUrl: string;
  /** Where the pool's notices go, at `debug` and by code. */
  readonly logger: Logger;
  /** Opens the pool; defaults to {@link connectPostgres}. Tests pass a fake driver. */
  readonly connect?: ConnectPostgres;
}

/**
 * Thrown by the dependency's start in place of the driver's error, so the
 * runtime's log line for a failed start carries the fault code alone and
 * never the driver's message or address. It keeps no `cause` for the same
 * reason.
 */
export class PostgresStartError extends Error {
  override readonly name = 'PostgresStartError';

  /** The driver's fault code, or {@link UNKNOWN_FAULT}. */
  readonly code: string;

  constructor(code: string) {
    super(`postgres failed to start: ${code}`);
    this.code = code;
  }
}

/**
 * Opens a postgres.js pool on `databaseUrl`. Its notices, which postgres.js
 * prints to the console by default, go to `logger` at `debug`, by code.
 */
export const connectPostgres: ConnectPostgres = (databaseUrl, logger) => postgres(databaseUrl, {
  onnotice: (notice) => logger.debug({ code: notice.code }, 'postgres notice'),
});

/**
 * Ends the pool a failed start opened, if any. A failure to end it is
 * logged by fault code and goes no further, so the start's own fault code
 * is the one the runtime sees.
 */
async function endPool(pool: Sql | undefined, timeoutSeconds: number, logger: Logger): Promise<void> {
  try {
    await pool?.end({ timeout: timeoutSeconds });
  } catch (error) {
    logger.warn({ code: faultCode(error) }, 'postgres pool failed to end');
  }
}

/**
 * Runs `select 1` on a connection reserved for it. Alone there, a check cut
 * off by `signal` never takes another query down with it: on a shared
 * connection the driver would close both. A pool with no connection free in
 * time fails the check.
 */
async function checkPool(pool: Sql, signal: AbortSignal): Promise<void> {
  const connection = await pool.reserve().signal(signal);
  try {
    await connection.unsafe('select 1').signal(signal);
  } finally {
    connection.release();
  }
}

/**
 * Creates the Postgres dependency. Each start opens a pool and runs
 * `select 1` through drizzle; a failed start ends that pool and throws a
 * {@link PostgresStartError} naming the fault code. A stop ends the pool,
 * so the next start opens a fresh one: postgres.js refuses every query on
 * a pool once it has ended.
 *
 * Its check, for the ready route, is {@link checkPool}. A failed check throws
 * the fault code alone, because the health runner logs the error.
 */
export function createPostgresDependency(options: PostgresDependencyOptions): TypedDependency<PostgresClient> {
  const { databaseUrl, logger, connect = connectPostgres } = options;
  let open: PostgresDatabase | undefined;

  const client: PostgresClient = {
    get db(): PostgresDatabase {
      if (open === undefined) {
        throw new Error(`${POSTGRES_DEPENDENCY} is not running; await ensureStarted() first`);
      }
      return open;
    },
  };

  return createDependency({
    name: POSTGRES_DEPENDENCY,
    client,
    async onStart() {
      let pool: Sql | undefined;
      try {
        pool = connect(databaseUrl, logger);
        const db = drizzle(pool);
        await db.execute(sql`select 1`);
        open = db;
      } catch (error) {
        await endPool(pool, 0, logger);
        throw new PostgresStartError(faultCode(error));
      }
    },
    async onStop() {
      const db = open;
      open = undefined;
      await db?.$client.end({ timeout: POOL_END_TIMEOUT_SECONDS });
    },
    async check(signal) {
      try {
        await checkPool(client.db.$client, signal);
      } catch (error) {
        throw new Error(`postgres check failed: ${faultCode(error)}`);
      }
    },
  });
}
