# Bootstrap: the service core in a Next.js app

Bootstrap sets up `@open-tomato/service` in an app that has none of it. It
writes the runtime holder and its logger, the Postgres dependency when the
app has a database, the eager start when the user wants one, the three
health routes, the migration script and the API document. The example in
`examples/next-hello/` is the finished form of every file below.

## 1. Ask

Ask the user these five questions in one message, then wait for the answers.
Write no file before they are answered.

1. **Service id.** A lowercase, kebab-case name, such as `orders`. The runtime
   and every log line carry it.
2. **Database.** Postgres, or none. With Postgres, the connection string comes
   from `DATABASE_URL` in env.
3. **Other dependencies.** Anything besides Postgres that has a start and a
   stop, such as a cache. Bootstrap writes none of them. Each one is a
   `createDependency` in a file of its own, shaped like
   `src/service/postgres.ts`, and the user adds it after bootstrap.
4. **Clients.** Each HTTP API the app calls. Bootstrap writes none of them
   either. Each client is a typed plain client wrapped by `createHttpClient`,
   shaped like the example's `src/service/quotes-client.ts`, with its own URL
   key in config. The user adds it after bootstrap.
5. **Start.** `eager` starts the database in `register()`, before the first
   request. `lazy` starts it on the first route that needs it. With no
   database, pick `lazy`.

Read the answers back as one list, and wait for a yes before writing.

The answers set what the files below contain:

- With Postgres: `postgres.ts`, `drizzle.config.ts`, `scripts/migrate.ts`, the
  `DATABASE_URL` key and the `postgres` dependency are written. Without it,
  delete those lines wherever they appear below.
- Eager start: `instrumentation.ts` is written. Lazy start: it is not, and the
  `START_MODE` default in `config.ts` is `lazy`.

## 2. Check the app

- `tsconfig.json` allows `resolveJsonModule`, because `src/api/openapi.ts`
  imports `package.json`. The example's `tsconfig.json` is the model.
- `.gitignore` covers `.next/`, `.docs/` and `node_modules/`.
- The packages the app needs are in `package.json`. The example's
  `package.json` lists them, and its `PICKS.md` records the choice. Copy the
  versions from there.

Installs are the user's. For each package the app lacks, hand the user one
install line and wait; run none yourself. The core and the logger are these
two names, which the example takes as packed tarballs from `.packs/`; see
its README for that route:

```sh
bun add @open-tomato/service @open-tomato/service-logger
```

The core must be newer than 2.1.0, because the ready route calls
`runtime.checkHealth()` and 2.1.0 does not have it. If the install gives
2.1.0 or older, stop and tell the user before writing any file.

The API document needs `@asteasolutions/zod-to-openapi` and `swagger-ui-dist`.
With Postgres, add `postgres` and `drizzle-orm`, and `drizzle-kit` as a dev
dependency. Add `zod` too, at the range the example's `package.json` gives: it
is the core's own dependency, but the app's files import it directly, so the app
declares it. A package that is not in the example's `PICKS.md` is not added
without the dependency vetting step.

## 3. Write the files

Paths are from the app's root. Write them in the order below.

### Config and the logger

The env contract. Its keys are the answers from step 1; the example's file
has every key, and the template keeps only the ones the answers ask for.

```ts
import { BaseServiceConfigSchema } from '@open-tomato/service';
import { z } from 'zod';

/** The service's id, as the runtime and the logs report it. */
export const SERVICE_ID = '<service id>';

/**
 * The app's env contract: the core's base config, extended with the keys the
 * app reads. Keep `DATABASE_URL` only with Postgres, and set the default of
 * `START_MODE` to the start the user chose.
 */
export const ServiceConfigSchema = BaseServiceConfigSchema.extend({
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  START_MODE: z.enum(['eager', 'lazy']).default('eager'),
});

/** The config after parsing, defaults filled in. */
export type ServiceConfig = z.output<typeof ServiceConfigSchema>;

/** The env keys {@link loadConfig} reads. */
export type ConfigEnv = Readonly<Record<string, string | undefined>>;

/** Thrown by {@link loadConfig}; its message names the bad keys, never their values. */
export class ConfigError extends Error {
  override readonly name = 'ConfigError';

  /** The env keys that failed, in schema order. */
  readonly keys: readonly string[];

  constructor(keys: readonly string[]) {
    super(`invalid env: ${keys.join(', ')}`);
    this.keys = keys;
  }
}

/**
 * Reads the config once from `env`. A bad or missing key throws a
 * {@link ConfigError} naming the key alone, so a connection string never
 * reaches a log.
 */
export function loadConfig(env: ConfigEnv): ServiceConfig {
  const result = ServiceConfigSchema.safeParse({
    serviceId: SERVICE_ID,
    DATABASE_URL: env['DATABASE_URL'],
    START_MODE: env['START_MODE'] === ''
      ? undefined
      : env['START_MODE'],
  });
  if (result.success) {
    return result.data;
  }
  const keys = [...new Set(result.error.issues.map((issue) => String(issue.path[0] ?? '(root)')))];
  throw new ConfigError(keys);
}
```

The root logger, JSON on a pipe and a drawn line at a terminal.

<!-- from: src/service/logger.ts -->
```ts
import type { Logger as CoreLogger } from '@open-tomato/service';
import type { LogFormat, Logger, LogLevel } from '@open-tomato/service-logger';

import { inDomain, scoped, TRACE_ID_FIELD } from '@open-tomato/service';
import { createLogger } from '@open-tomato/service-logger';

import { SERVICE_ID } from '../config';

/** Where the logger writes: a stream with a `write`, and `isTTY` when it is a terminal. */
export interface LogStream {
  write(line: string): unknown;
  readonly isTTY?: boolean;
}

/** Options for {@link createServiceLogger}; every one has a default. */
export interface ServiceLoggerOptions {
  /** The stream records go to. Defaults to `process.stdout`. */
  readonly stream?: LogStream;
  /** The least level written. Defaults to `LOG_LEVEL`, then `info`. */
  readonly level?: LogLevel;
}

/**
 * Picks the record format for a stream: a terminal line when the stream is a
 * TTY, pino's JSON record on a pipe or a file, as a log collector reads it.
 */
export function formatFor(stream: LogStream): LogFormat {
  return stream.isTTY === true
    ? 'terminal'
    : 'json';
}

/**
 * Creates the example's root logger, named after the service: JSON on a
 * pipe, a drawn line at a terminal.
 */
export function createServiceLogger(options: ServiceLoggerOptions = {}): Logger {
  const stream = options.stream ?? process.stdout;
  return createLogger(SERVICE_ID, {
    ...(options.level === undefined
      ? {}
      : { level: options.level }),
    channels: [{ stream, format: formatFor(stream) }],
  });
}

/**
 * Returns a child of `logger` whose records carry `domain` and `scope`, the
 * breadcrumb of one file's workflow.
 */
export function workflowLogger(logger: CoreLogger, domain: string, scope: string): CoreLogger {
  return scoped(inDomain(logger, domain), scope);
}

/** Returns a child of `logger` whose records carry the request's `traceId`. */
export function requestLogger(logger: CoreLogger, traceId: string): CoreLogger {
  return logger.child({ [TRACE_ID_FIELD]: traceId });
}
```

### The database, with Postgres only

The Postgres dependency: a pool opened on start, checked with `select 1`, and
ended on stop. The ready route runs the same `select 1` as its check. A
failed start or check is logged by fault code alone.

<!-- from: src/service/postgres.ts -->
```ts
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
```

The drizzle-kit config. It needs no connection: `drizzle-kit generate` writes
`drizzle/` from `src/db/schema.ts`, which the app writes from its own tables.

<!-- from: drizzle.config.ts -->
```ts
import { defineConfig } from 'drizzle-kit';

/**
 * drizzle-kit's config: `drizzle-kit generate` reads the schema and writes
 * the SQL migration into `drizzle/`. It needs no connection, so the config
 * holds none; `bun run db:migrate` applies the migrations with
 * `DATABASE_URL` from env.
 */
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema.ts',
  out: './drizzle',
});
```

The migration script, behind `db:migrate`. It applies the migrations in
`drizzle/` and logs by fault code.

<!-- from: scripts/migrate.ts -->
```ts
import type { ConfigEnv } from '../src/config';
import type { Logger } from '@open-tomato/service';

import { join } from 'node:path';

import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';

import { ConfigError, ServiceConfigSchema } from '../src/config';
import { createServiceLogger, workflowLogger } from '../src/service/logger';
import { faultCode } from '../src/service/postgres';

/** The drizzle-kit output this script applies, beside `scripts/`. */
export const MIGRATIONS_FOLDER = join(import.meta.dirname, '..', 'drizzle');

/** Applies the migrations in `migrationsFolder` to the database at `databaseUrl`. */
export type ApplyMigrations = (databaseUrl: string, migrationsFolder: string, logger: Logger) => Promise<void>;

/** Options for {@link runMigrate}. */
export interface RunMigrateOptions {
  /** The env `DATABASE_URL` is read from. */
  readonly env: ConfigEnv;
  /** Where the outcome is logged. */
  readonly logger: Logger;
  /** Applies the migrations; defaults to {@link applyWithPostgres}. */
  readonly apply?: ApplyMigrations;
  /** The migrations' folder; defaults to {@link MIGRATIONS_FOLDER}. */
  readonly migrationsFolder?: string;
}

/**
 * Reads `DATABASE_URL` from `env` through the env contract's own rule. A bad
 * or missing value throws a {@link ConfigError} naming the key alone.
 */
export function readDatabaseUrl(env: ConfigEnv): string {
  const result = ServiceConfigSchema.shape.DATABASE_URL.safeParse(env['DATABASE_URL']);
  if (!result.success) {
    throw new ConfigError(['DATABASE_URL']);
  }
  return result.data;
}

/**
 * Applies the migrations over one postgres.js connection, through drizzle's
 * migrator, and closes the connection whether or not they applied. Notices,
 * such as Postgres's note that drizzle's own schema already exists, go to
 * `debug` by code.
 */
export const applyWithPostgres: ApplyMigrations = async (databaseUrl, migrationsFolder, logger) => {
  const client = postgres(databaseUrl, {
    max: 1,
    onnotice: (notice) => logger.debug({ code: notice.code }, 'postgres notice'),
  });
  try {
    await migrate(drizzle(client), { migrationsFolder });
  } finally {
    await client.end();
  }
};

/**
 * Runs `db:migrate`: reads `DATABASE_URL`, applies the migrations, and
 * returns the process's exit code, `0` once they are applied and `1` on a
 * bad env or a failed run. A failure is logged by its key or its fault
 * code, never the connection string or the driver's message.
 */
export async function runMigrate(options: RunMigrateOptions): Promise<number> {
  const { env, logger, apply = applyWithPostgres, migrationsFolder = MIGRATIONS_FOLDER } = options;
  let databaseUrl: string;
  try {
    databaseUrl = readDatabaseUrl(env);
  } catch (error) {
    if (error instanceof ConfigError) {
      logger.error({ keys: error.keys }, error.message);
      return 1;
    }
    throw error;
  }
  try {
    await apply(databaseUrl, migrationsFolder, logger);
  } catch (error) {
    logger.error({ code: faultCode(error) }, 'migrations failed');
    return 1;
  }
  logger.info('migrations applied');
  return 0;
}

if (import.meta.main) {
  const logger = workflowLogger(createServiceLogger(), 'db', 'migrate');
  process.exitCode = await runMigrate({ env: process.env, logger });
}
```

### The runtime holder

The holder keeps one runtime on `globalThis`, so `instrumentation.ts` and the
routes share it even when Next.js loads two module copies. The template is
the example's holder with the Postgres dependency. Without Postgres, remove
its import lines, the `postgres` entry of `ServiceRuntime` (leave
`Readonly<Record<never, never>>` in its place), the `dependencies` entry of
`createServiceRuntime`, and `STOP_TIMEOUT_MS`. Add a client to `clients` only
when the user named one, with its type entry.

```ts
import type { PostgresClient } from './postgres';
import type { ServiceConfig } from '../config';
import type { Logger, Runtime, ServiceIdentity, TypedDependency } from '@open-tomato/service';

import { createRuntime, resolveIdentity } from '@open-tomato/service';
import { vercel } from '@open-tomato/service/detectors';

import { loadConfig } from '../config';

import { createServiceLogger, workflowLogger } from './logger';
import { createPostgresDependency, POOL_END_TIMEOUT_SECONDS } from './postgres';

/**
 * The key the holder lives under on `globalThis`. `Symbol.for` reads the
 * process-wide registry, so every module copy Next.js loads finds the same
 * key and so the same runtime.
 */
export const RUNTIME_KEY = Symbol.for('open-tomato.<service id>.runtime');

/**
 * Milliseconds each dependency's stop gets: a second more than the Postgres
 * pool's own end timeout, so the pool closes its sockets before the runtime
 * reports it as timed out.
 */
export const STOP_TIMEOUT_MS = (POOL_END_TIMEOUT_SECONDS + 1) * 1_000;

/** The app's runtime: the Postgres dependency under `deps.postgres`. */
export type ServiceRuntime = Runtime<
  Readonly<Record<'postgres', TypedDependency<PostgresClient>>>,
  Readonly<Record<never, never>>
>;

/** What the holder keeps on `globalThis`: one runtime, its root logger and, once asked for, the identity. */
interface Holder {
  readonly runtime: ServiceRuntime;
  readonly logger: Logger;
  readonly identity?: Promise<ServiceIdentity>;
}

/** `globalThis`, as the holder reads and writes it. */
type HolderStore = { [RUNTIME_KEY]?: Holder };

function store(): HolderStore {
  return globalThis as typeof globalThis & HolderStore;
}

/**
 * Creates the app's runtime from its config: the Postgres dependency on
 * `DATABASE_URL`. It logs under its own breadcrumb. Nothing starts until
 * `ensureStarted()`.
 */
export function createServiceRuntime(config: ServiceConfig, logger: Logger): ServiceRuntime {
  return createRuntime({
    serviceId: config.serviceId,
    dependencies: {
      postgres: createPostgresDependency({
        databaseUrl: config.DATABASE_URL,
        logger: workflowLogger(logger, 'Postgres', 'pool'),
      }),
    },
    logger: workflowLogger(logger, 'Runtime', 'lifecycle'),
    stopTimeoutMs: STOP_TIMEOUT_MS,
  });
}

/**
 * The holder on `globalThis`, created on the first call from any module copy.
 * The config is read from env here, not at import, so `next build` can load
 * a route without one.
 *
 * @throws `ConfigError` naming the bad env keys; no holder is kept, so the
 *   next call reads env again.
 */
function holder(): Holder {
  const existing = store()[RUNTIME_KEY];
  if (existing !== undefined) {
    return existing;
  }
  const config = loadConfig(process.env);
  const logger = createServiceLogger();
  const created: Holder = { runtime: createServiceRuntime(config, logger), logger };
  store()[RUNTIME_KEY] = created;
  return created;
}

/**
 * The one runtime of this process, shared by `instrumentation.ts` and every
 * route, whichever module copy each loaded. A route reads health from it and
 * its dependencies only after {@link ensureStarted}.
 *
 * @throws `ConfigError` naming the bad env keys.
 */
export function getRuntime(): ServiceRuntime {
  return holder().runtime;
}

/**
 * The service identity, resolved once per process with `resolveIdentity` and
 * the `vercel` detector, and kept for the envelope's error helper. A call
 * before the first start resolves it then; every later call answers the same
 * promise.
 *
 * @throws `ConfigError` naming the bad env keys.
 */
export function getIdentity(): Promise<ServiceIdentity> {
  const current = holder();
  if (current.identity !== undefined) {
    return current.identity;
  }
  const identity = resolveIdentity({
    config: { detectors: [vercel] },
    logger: workflowLogger(current.logger, 'Runtime', 'identity'),
  });
  store()[RUNTIME_KEY] = { ...current, identity };
  return identity;
}

/**
 * Starts the runtime and resolves the identity beside it. The runtime's start
 * is memoised, so concurrent calls share one, and a failed start is rolled
 * back and tried again on the next call; the identity resolves once either
 * way.
 *
 * @throws `ConfigError` naming the bad env keys, or the failing dependency's
 *   error, such as a `PostgresStartError`.
 */
export async function ensureStarted(): Promise<void> {
  const runtime = getRuntime();
  await Promise.all([getIdentity(), runtime.ensureStarted()]);
}
```

The eager start, with the `START_MODE` check. Only with an eager start. When
the database is down at boot, the app comes up unready, and each poll of
`/health/ready` tries the start again.

<!-- from: instrumentation.ts -->
```ts
/** The `NEXT_RUNTIME` value Next.js sets when it loads this file for the Node runtime. */
export const NODE_RUNTIME = 'nodejs';

/**
 * Next.js calls this once per server instance, before the first request.
 * Under the Node runtime, with `START_MODE` of `eager`, it awaits the shared
 * runtime's `ensureStarted()`, so the dependencies are up before traffic;
 * with `lazy` it starts nothing and the first route to await
 * `ensureStarted()` starts them. Under any other runtime it does nothing.
 *
 * A failed start does not fail the boot. Next.js would answer 500 on every
 * route until a restart, `/health/live` included, and a restart does not
 * bring a database back. The app comes up unready instead. No timer retries:
 * the next poll of `/health/ready`, or the next request to a route that
 * awaits `ensureStarted()`, tries the start again. The runtime has logged the
 * failure itself by then.
 *
 * The config and the runtime holder are imported inside the Node branch, so
 * the edge bundle of this file carries neither.
 *
 * @throws `ConfigError` naming the bad env keys, in either mode, and the
 *   error of a runtime that cannot be created: no retry mends those.
 */
export async function register(): Promise<void> {
  if (process.env['NEXT_RUNTIME'] !== NODE_RUNTIME) {
    return;
  }
  const { loadConfig } = await import('./src/config');
  if (loadConfig(process.env).START_MODE === 'lazy') {
    return;
  }
  const { ensureStarted, getRuntime } = await import('./src/service/runtime');
  const { logger } = getRuntime();
  try {
    await ensureStarted();
  } catch {
    logger.warn({ startMode: 'eager' }, 'eager start failed; serving unready until a retry succeeds');
  }
}
```

### The health routes

Write all three. `GET /health` answers the runtime's report with the status
code the core maps its `status` to. It starts nothing and probes nothing.

<!-- from: app/health/route.ts -->
```ts
import { HEALTH_HTTP_STATUS } from '@open-tomato/service';

import { getRuntime } from '../../src/service/runtime';

/** Every request reads the runtime's statuses afresh; Next.js never renders this route at build time. */
export const dynamic = 'force-dynamic';

/**
 * `GET /health`: the core's health report, with the HTTP status
 * `HEALTH_HTTP_STATUS` maps its `status` to and `Cache-Control: no-store`.
 * The body is `runtime.health()` as is, never the envelope, so it carries the
 * same `status` field as an Express service's `/health`.
 *
 * It starts nothing and probes nothing: it reads the statuses the runtime
 * holds. Before the first start it answers 200 `degraded`, so a lazy start's
 * probe lets the first request through; a failed Postgres start answers 503
 * until a later start succeeds.
 *
 * @throws `ConfigError` naming the bad env keys, which Next.js answers with 500.
 */
export function GET(): Response {
  const report = getRuntime().health();
  return Response.json(report, {
    status: HEALTH_HTTP_STATUS[report.status],
    headers: { 'Cache-Control': 'no-store' },
  });
}
```

`GET /health/ready` says whether the instance should take traffic, so it is
the one a monitor or a load balancer polls. It runs the dependencies' checks.

<!-- from: app/health/ready/route.ts -->
```ts
import { getRuntime } from '../../../src/service/runtime';

/** The status answered when the service should take traffic. */
const READY_HTTP_STATUS = 200;
/** The status answered when it should not. */
const NOT_READY_HTTP_STATUS = 503;

/** Every request asks the runtime afresh; Next.js never renders this route at build time. */
export const dynamic = 'force-dynamic';

/**
 * `GET /health/ready`: whether this instance should take traffic, for a
 * monitor or a load balancer to poll. It answers 200 when the report's
 * `ready` is true and 503 when it is false, with `Cache-Control: no-store`.
 * The body is the core's health report, never the envelope, so it reads the
 * same as an Express service's `/health/ready`.
 *
 * It runs the dependencies' checks through `runtime.checkHealth()`, which
 * reuses a finished run for a few seconds, so a database that went down after
 * the start turns it 503 until the database is back. Before the first start it
 * answers 200 and starts nothing, so a lazy start's first request gets through.
 *
 * After a failed start, eager or lazy, the poll tries the start again. A try
 * still running reads `starting`, which the core counts as ready, so a
 * database that hangs instead of refusing answers 200 until that try fails.
 *
 * @throws `ConfigError` naming the bad env keys, which Next.js answers with 500.
 */
export async function GET(): Promise<Response> {
  const report = await getRuntime().checkHealth();
  return Response.json(report, {
    status: report.ready
      ? READY_HTTP_STATUS
      : NOT_READY_HTTP_STATUS,
    headers: { 'Cache-Control': 'no-store' },
  });
}
```

`GET /health/live` says the process answers, and reads no dependency. Point
whatever restarts the app at this one, never at the ready route: a restart
does not bring a database back.

<!-- from: app/health/live/route.ts -->
```ts
/** Every request is answered by the process; Next.js never renders this route at build time. */
export const dynamic = 'force-dynamic';

/**
 * `GET /health/live`: 200 with `{ live: true }` while the process answers,
 * for whatever restarts a hung one. It reads neither the runtime nor its
 * dependencies, because a restart does not bring a database back: that is
 * `/health/ready`'s to report. `Cache-Control: no-store` keeps a cache from
 * answering for a process that is gone.
 */
export function GET(): Response {
  return Response.json({ live: true }, { headers: { 'Cache-Control': 'no-store' } });
}
```

### The API document

The envelope and its error helper. Its `catch` path reports each error once
through the core's `reportError`.

<!-- from: src/api/envelope.ts -->
```ts
import type { ErrorsConfig, Logger, ServiceIdentity } from '@open-tomato/service';

import { AppError, CircuitOpenError, isTraceId, reportError } from '@open-tomato/service';

import { requestLogger } from '../service/logger';
import { getIdentity, getRuntime } from '../service/runtime';

/** A route's answer when it succeeded. */
export interface SuccessEnvelope<T> {
  readonly success: true;
  readonly data: T;
}

/** A route's answer when it failed: a name and a message safe to show the caller. */
export interface FailureEnvelope {
  readonly success: false;
  readonly error: { readonly name: string; readonly message: string };
}

/** The name a failure answers with when the error is not one of the core's classes. */
export const GENERIC_ERROR_NAME = 'Error';

/** The header a caller's trace id is read from, as the Express adapter reads it. */
export const REQUEST_ID_HEADER = 'x-request-id';

/**
 * The service's `errors` option, the one place to add `onError`, a `format`
 * or `throwOnError`. Empty in the example: every error is absorbed and
 * answered with the core's default formatter.
 */
export const SERVICE_ERRORS: ErrorsConfig = {};

/**
 * Answers `data` in the success envelope, `{ success: true, data }`.
 *
 * @param data - The route's result, serialisable as JSON.
 * @param init - The status and headers; 200 when absent.
 */
export function ok<T>(data: T, init?: ResponseInit): Response {
  const body: SuccessEnvelope<T> = { success: true, data };
  return Response.json(body, init);
}

/** What {@link answerError} reads from the holder unless it is given it. */
export interface AnswerErrorOptions {
  /** The logger the error's line is written to; the runtime's when absent. */
  readonly logger?: Logger;
  /** The `errors` option; {@link SERVICE_ERRORS} when absent. */
  readonly errors?: ErrorsConfig;
  /** The service identity; the holder's when absent. */
  readonly identity?: ServiceIdentity;
}

/** The name of a core error class the error is an instance of, else {@link GENERIC_ERROR_NAME}. */
function errorName(error: unknown): string {
  return error instanceof AppError || error instanceof CircuitOpenError
    ? error.name
    : GENERIC_ERROR_NAME;
}

/** The request's trace id: its `x-request-id` when the core accepts it, else a new UUID. */
function traceIdOf(request: Request): string {
  const header = request.headers.get(REQUEST_ID_HEADER);
  return isTraceId(header)
    ? header
    : crypto.randomUUID();
}

/**
 * A route's `catch`: reports `error` through the core's `reportError`, then
 * answers it in the failure envelope. The report's context is
 * `transport: 'http'`, the request's method and path, its trace id and the
 * service identity, so `errors.onError` is called once with all four, and
 * the one log line carries the trace id.
 *
 * An absorbed error answers the formatted response's status, with the name
 * of the core error class it is (a generic name for any other error) and the
 * response's message, which for a 5xx is the core's generic text, never the
 * error's own.
 *
 * @param error - What the route's `try` threw.
 * @param request - The request the route was answering.
 * @param options - The logger, `errors` and identity, when not the holder's.
 * @returns The failure envelope, for an absorbed error.
 * @throws The error itself, unchanged, when `errors.throwOnError` escalates it;
 *   `ConfigError` when the holder is needed and env is bad.
 */
export async function answerError(error: unknown, request: Request, options: AnswerErrorOptions = {}): Promise<Response> {
  const traceId = traceIdOf(request);
  const identity = options.identity ?? await getIdentity();
  const outcome = reportError(error, {
    logger: requestLogger(options.logger ?? getRuntime().logger, traceId),
    errors: options.errors ?? SERVICE_ERRORS,
    context: {
      transport: 'http',
      entry: { method: request.method, path: new URL(request.url).pathname },
      traceId,
      identity,
    },
  });
  if (outcome.kind === 'escalated') {
    throw outcome.error;
  }
  const body: FailureEnvelope = {
    success: false,
    error: { name: errorName(error), message: outcome.response.body.message },
  };
  return Response.json(body, { status: outcome.response.status });
}
```

The contracts for the document and the Swagger UI page.

<!-- from: src/api/contracts/docs.ts -->
```ts
import { z } from 'zod';

/**
 * The answer of `GET /api/openapi.json`: the OpenAPI document itself, bare,
 * as Swagger UI and other readers fetch it. The contract checks the fields a
 * reader needs first and leaves the rest of the document open.
 */
export const OpenApiDocumentResponseSchema = z.looseObject({
  openapi: z.string().describe('The OpenAPI version the document declares.'),
  info: z.looseObject({
    title: z.string().describe('The API\'s title.'),
    version: z.string().describe('The API\'s version.'),
  }).describe('What the document describes.'),
  paths: z.record(z.string(), z.unknown()).describe('One path item per path the API serves.'),
}).describe('The OpenAPI 3.1 document of this API.');

/** A parsed `GET /api/openapi.json` answer. */
export type OpenApiDocumentResponse = z.output<typeof OpenApiDocumentResponseSchema>;

/** The answer of `GET /api/docs`: the Swagger UI page, as HTML. */
export const SwaggerUiPageResponseSchema = z.string()
  .describe('The Swagger UI page, which renders /api/openapi.json.');

/** The `swagger-ui-dist` files the page loads, and so the only names `GET /api/docs/{asset}` serves. */
export const SWAGGER_UI_ASSET_NAMES = ['swagger-ui.css', 'swagger-ui-bundle.js'] as const;

/** One of {@link SWAGGER_UI_ASSET_NAMES}. */
export type SwaggerUiAssetName = (typeof SWAGGER_UI_ASSET_NAMES)[number];

/** The path of `GET /api/docs/{asset}`: the name of one file the page loads. */
export const SwaggerUiAssetParamsSchema = z.object({
  asset: z.enum(SWAGGER_UI_ASSET_NAMES).describe('The file\'s name in swagger-ui-dist.'),
});

/** The answer of `GET /api/docs/{asset}`: the file's text, as `swagger-ui-dist` ships it. */
export const SwaggerUiAssetResponseSchema = z.string()
  .describe('The file\'s text: a stylesheet or a script.');
```

The page's HTML, and the reader of the two files the page loads.

<!-- from: src/api/swagger-ui.ts -->
```ts
import type { SwaggerUiAssetName } from './contracts/docs';

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** The path the page fetches the API document from. */
export const OPENAPI_DOCUMENT_PATH = '/api/openapi.json';

/** The path the page loads its files from, one `/<name>` below it. */
export const SWAGGER_UI_ASSET_PATH = '/api/docs';

/** The content type each file the page loads is answered with. */
export const SWAGGER_UI_CONTENT_TYPES: Readonly<Record<SwaggerUiAssetName, string>> = {
  'swagger-ui.css': 'text/css; charset=utf-8',
  'swagger-ui-bundle.js': 'text/javascript; charset=utf-8',
};

/**
 * The directory `swagger-ui-dist` is installed in, read from the working
 * directory: `next start`, `next dev` and the tests all run in the example's
 * directory, whose `node_modules` holds the package.
 */
export function swaggerUiDir(cwd: string = process.cwd()): string {
  return join(cwd, 'node_modules', 'swagger-ui-dist');
}

/**
 * Reads one of the files the page loads from `swagger-ui-dist`.
 *
 * @param name - The file's name, one of `SWAGGER_UI_ASSET_NAMES`, which the
 *   route parses the request's name against, so no path a caller sends is read.
 * @param dir - The package's directory; {@link swaggerUiDir} when absent.
 * @returns The file's text.
 * @throws The file system's error when the package is not installed.
 */
export function readSwaggerUiAsset(name: SwaggerUiAssetName, dir: string = swaggerUiDir()): Promise<string> {
  return readFile(join(dir, name), 'utf8');
}

/**
 * The Swagger UI page: `swagger-ui-dist`'s stylesheet and bundle, loaded
 * from {@link SWAGGER_UI_ASSET_PATH}, rendering the document at
 * {@link OPENAPI_DOCUMENT_PATH}. Every value in it is a constant, so no
 * request input reaches the HTML.
 *
 * @param title - The page's title.
 */
export function swaggerUiPage(title: string): string {
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${title}</title>`,
    `<link rel="stylesheet" href="${SWAGGER_UI_ASSET_PATH}/swagger-ui.css">`,
    '</head>',
    '<body>',
    '<div id="swagger-ui"></div>',
    `<script src="${SWAGGER_UI_ASSET_PATH}/swagger-ui-bundle.js"></script>`,
    '<script>',
    `window.ui = SwaggerUIBundle({ url: '${OPENAPI_DOCUMENT_PATH}', dom_id: '#swagger-ui', deepLinking: true });`,
    '</script>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
}
```

The operations list. Bootstrap writes the three entries for the document and
the page; `create-route` adds one entry per route. The example's file also
lists its greetings and quotes routes, which an app that is only set up does
not have.

```ts
import type { ZodObject, ZodType } from 'zod';

import {
  OpenApiDocumentResponseSchema,
  SwaggerUiAssetParamsSchema,
  SwaggerUiAssetResponseSchema,
  SwaggerUiPageResponseSchema,
} from './contracts/docs';

/** An HTTP method a route file can export, as Next.js names the export. */
export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/**
 * One operation of the API: one exported HTTP method of one route file under
 * `app/api/`. Next.js loads a route module on its first hit, so no route can
 * register itself; this entry is how the API document learns of it.
 */
export interface Operation {
  /** The method, as the route file exports it. */
  readonly method: HttpMethod;
  /**
   * The path, as the caller requests it, from the site root; a dynamic
   * segment, `[name]` in the route's directory, is written `{name}`.
   */
  readonly path: string;
  /** One line saying what the operation does. */
  readonly summary: string;
  /** The JSON body's contract; absent when the operation takes no body. */
  readonly request?: ZodType;
  /** The contract of the path's dynamic segments; absent when it has none. */
  readonly params?: ZodObject;
  /**
   * The contract of the success envelope's `data`; of the whole answer when
   * {@link Operation.enveloped} is `false`.
   */
  readonly response: ZodType;
  /**
   * Whether the success answer is the envelope around `response`; `true`
   * when absent. The API document and its page answer their content bare,
   * as Swagger UI reads it. A failure is always the failure envelope.
   */
  readonly enveloped?: boolean;
  /** The media types the success answer comes in; `application/json` alone when absent. */
  readonly mediaTypes?: readonly string[];
}

/** Every operation the app serves, one entry per exported method of each `app/api/**\/route.ts`. */
export const OPERATIONS: readonly Operation[] = [
  {
    method: 'GET',
    path: '/api/openapi.json',
    summary: 'Answer this OpenAPI 3.1 document, as JSON.',
    response: OpenApiDocumentResponseSchema,
    enveloped: false,
  },
  {
    method: 'GET',
    path: '/api/docs',
    summary: 'Answer the Swagger UI page that renders this document.',
    response: SwaggerUiPageResponseSchema,
    enveloped: false,
    mediaTypes: ['text/html'],
  },
  {
    method: 'GET',
    path: '/api/docs/{asset}',
    summary: 'Answer one of the Swagger UI page\'s script and style files.',
    params: SwaggerUiAssetParamsSchema,
    response: SwaggerUiAssetResponseSchema,
    enveloped: false,
    mediaTypes: ['text/css', 'text/javascript'],
  },
  // create-route adds one entry per exported method of each new route here.
];
```

The OpenAPI builder, which reads the operations list.

<!-- from: src/api/openapi.ts -->
```ts
import type { Operation } from './operations';
import type { RouteConfig } from '@asteasolutions/zod-to-openapi';
import type { ZodType } from 'zod';

import { OpenApiGeneratorV31, OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';

import packageJson from '../../package.json';

import { OPERATIONS } from './operations';

/** The OpenAPI document {@link buildOpenApiDocument} answers. */
export type OpenApiDocument = ReturnType<OpenApiGeneratorV31['generateDocument']>;

/** The OpenAPI version the document declares. */
export const OPENAPI_VERSION = '3.1.0';

/** The API's version: the example's own, from its `package.json`. */
export const API_VERSION: string = packageJson.version;

/** The document's title, unless the caller names another. */
export const DEFAULT_TITLE = 'next-hello';

/** The media type every request body and every answer is sent as. */
const JSON_MEDIA_TYPE = 'application/json';

/**
 * The failure envelope, `{ success: false, error: { name, message } }`, as
 * `src/api/envelope.ts` answers it.
 */
export const FailureEnvelopeSchema = z.object({
  success: z.literal(false),
  error: z.object({
    name: z.string().describe('The core error class\'s name, or a generic one.'),
    message: z.string().describe('A message safe to show the caller; generic for a 5xx.'),
  }),
}).describe('The answer of a failed request.');

/** What {@link buildOpenApiDocument} builds the document from. */
export interface BuildOpenApiOptions {
  /** The API's version, shown in the document's `info`. */
  readonly version: string;
  /** The document's title; {@link DEFAULT_TITLE} when absent. */
  readonly title?: string;
  /** The operations to describe; {@link OPERATIONS} when absent. */
  readonly operations?: readonly Operation[];
}

/** The success envelope, `{ success: true, data }`, around the operation's contract. */
function successEnvelope(data: ZodType): ZodType {
  return z.object({ success: z.literal(true), data }).describe('The answer of a successful request.');
}

/** The schema of an operation's success answer: the envelope around its contract, or the contract bare. */
function successSchema(operation: Operation): ZodType {
  return operation.enveloped === false
    ? operation.response
    : successEnvelope(operation.response);
}

/** The route config of one operation: its success answer, its failure answer, its path parameters and its body, if any. */
function routeOf(operation: Operation): RouteConfig {
  const schema = successSchema(operation);
  const mediaTypes = operation.mediaTypes ?? [JSON_MEDIA_TYPE];
  const route: RouteConfig = {
    method: operation.method.toLowerCase() as RouteConfig['method'],
    path: operation.path,
    summary: operation.summary,
    responses: {
      200: {
        description: operation.enveloped === false
          ? 'The answer itself, with no envelope.'
          : 'The success envelope.',
        content: Object.fromEntries(mediaTypes.map((mediaType) => [mediaType, { schema }])),
      },
      default: {
        description: 'The failure envelope, with the error\'s status.',
        content: { [JSON_MEDIA_TYPE]: { schema: FailureEnvelopeSchema } },
      },
    },
  };
  const body = operation.request === undefined
    ? undefined
    : { required: true, content: { [JSON_MEDIA_TYPE]: { schema: operation.request } } };
  return body === undefined && operation.params === undefined
    ? route
    : { ...route, request: { params: operation.params, body } };
}

/**
 * Builds the OpenAPI 3.1 document of the API from the static operations
 * list: one path item per operation, its 200 answer the success envelope
 * around the operation's contract, its `default` answer the failure envelope,
 * and its request body, when it takes one, the request contract. An
 * operation that answers bare (`enveloped: false`) has its contract as the
 * 200 answer, in each of its media types; a dynamic segment's contract
 * becomes the path's parameters.
 *
 * @param options - The version, and the title and operations when not the defaults.
 * @returns The document, a plain object serialisable as JSON.
 * @throws Error when two operations share a method and a path.
 */
export function buildOpenApiDocument(options: BuildOpenApiOptions): OpenApiDocument {
  const operations = options.operations ?? OPERATIONS;
  const seen = new Set<string>();
  const registry = new OpenAPIRegistry();
  for (const operation of operations) {
    const key = `${operation.method} ${operation.path}`;
    if (seen.has(key)) {
      throw new Error(`two operations share ${key}`);
    }
    seen.add(key);
    registry.registerPath(routeOf(operation));
  }
  return new OpenApiGeneratorV31(registry.definitions).generateDocument({
    openapi: OPENAPI_VERSION,
    info: { title: options.title ?? DEFAULT_TITLE, version: options.version },
  });
}
```

The routes that answer the document and the page. They do not start the
runtime, so the document is served while Postgres is down.

<!-- from: app/api/openapi.json/route.ts -->
```ts
import { answerError } from '../../../src/api/envelope';
import { API_VERSION, buildOpenApiDocument } from '../../../src/api/openapi';

/** The document is built on each request, so the build never runs this route. */
export const dynamic = 'force-dynamic';

/**
 * `GET /api/openapi.json`: the API's OpenAPI 3.1 document, built from the
 * static operations list at the example's own version. It answers the
 * document bare, not in the success envelope, since Swagger UI and every
 * other OpenAPI reader expect the document itself; a failure, such as two
 * operations at one method and path, is answered by the envelope's error
 * helper.
 *
 * It touches no dependency, so it does not start the runtime: the document
 * is served while Postgres is down.
 *
 * @param request - The request, read by the error helper for its method, path and trace id.
 * @throws The error itself when the service's `errors.throwOnError` escalates it.
 */
export async function GET(request: Request): Promise<Response> {
  try {
    return Response.json(buildOpenApiDocument({ version: API_VERSION }));
  } catch (error) {
    return answerError(error, request);
  }
}
```

<!-- from: app/api/docs/route.ts -->
```ts
import { answerError } from '../../../src/api/envelope';
import { DEFAULT_TITLE } from '../../../src/api/openapi';
import { swaggerUiPage } from '../../../src/api/swagger-ui';

/** The page is answered on each request, so the build never runs this route. */
export const dynamic = 'force-dynamic';

/** The content type of the page. */
const HTML_CONTENT_TYPE = 'text/html; charset=utf-8';

/**
 * `GET /api/docs`: the Swagger UI page, which loads `swagger-ui-dist`'s
 * stylesheet and bundle from `GET /api/docs/{asset}` and renders the
 * document at `GET /api/openapi.json`. The page is HTML, so it is answered
 * bare; a failure is answered by the envelope's error helper.
 *
 * It touches no dependency, so it does not start the runtime.
 *
 * @param request - The request, read by the error helper for its method, path and trace id.
 * @throws The error itself when the service's `errors.throwOnError` escalates it.
 */
export async function GET(request: Request): Promise<Response> {
  try {
    return new Response(swaggerUiPage(DEFAULT_TITLE), { headers: { 'content-type': HTML_CONTENT_TYPE } });
  } catch (error) {
    return answerError(error, request);
  }
}
```

<!-- from: app/api/docs/[asset]/route.ts -->
```ts
import { NotFoundError } from '@open-tomato/service';

import { SwaggerUiAssetParamsSchema } from '../../../../src/api/contracts/docs';
import { answerError } from '../../../../src/api/envelope';
import { readSwaggerUiAsset, SWAGGER_UI_CONTENT_TYPES } from '../../../../src/api/swagger-ui';

/** The file is read on each request, so the build never runs this route. */
export const dynamic = 'force-dynamic';

/** How long a browser may keep a file: a day, as the files change only with the package's version. */
export const CACHE_CONTROL = 'public, max-age=86400';

/** The route's dynamic segments, as Next.js hands them over. */
export interface AssetRouteContext {
  readonly params: Promise<{ readonly asset: string }>;
}

/**
 * `GET /api/docs/{asset}`: one of the files the Swagger UI page loads, read
 * from the installed `swagger-ui-dist`. The name is parsed with the
 * operation's contract, `SwaggerUiAssetParamsSchema`, whose list is the only
 * set of names read, so no path a caller sends reaches the file system; any
 * other name is answered as a 404 in the failure envelope, its message not
 * echoing the name.
 *
 * It touches no dependency, so it does not start the runtime.
 *
 * @param request - The request, read by the error helper for its method, path and trace id.
 * @param context - The route's dynamic segments.
 * @throws The error itself when the service's `errors.throwOnError` escalates it.
 */
export async function GET(request: Request, context: AssetRouteContext): Promise<Response> {
  try {
    const parsed = SwaggerUiAssetParamsSchema.safeParse(await context.params);
    if (!parsed.success) {
      throw new NotFoundError('No such Swagger UI file');
    }
    const { asset } = parsed.data;
    return new Response(await readSwaggerUiAsset(asset), {
      headers: {
        'content-type': SWAGGER_UI_CONTENT_TYPES[asset],
        'cache-control': CACHE_CONTROL,
        'x-content-type-options': 'nosniff',
      },
    });
  } catch (error) {
    return answerError(error, request);
  }
}
```

The export script, behind `openapi:export`, which writes `.docs/openapi.json`.

<!-- from: scripts/export-openapi.ts -->
```ts
import type { BuildOpenApiOptions } from '../src/api/openapi';

import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { API_VERSION, buildOpenApiDocument } from '../src/api/openapi';
import { createServiceLogger, workflowLogger } from '../src/service/logger';

/** Where the document is written: `.docs/openapi.json`, beside `scripts/`. */
export const OPENAPI_OUTPUT = join(import.meta.dirname, '..', '.docs', 'openapi.json');

/** Spaces of indentation in the written JSON. */
const JSON_INDENT = 2;

/**
 * Builds the OpenAPI document and writes it to `outputPath`, creating its
 * directory, as indented JSON ending in a newline.
 *
 * @param outputPath - The file to write; {@link OPENAPI_OUTPUT} when absent.
 * @param options - The document's options; the example's version when absent.
 * @returns The path written.
 */
export async function exportOpenApi(
  outputPath: string = OPENAPI_OUTPUT,
  options: BuildOpenApiOptions = { version: API_VERSION },
): Promise<string> {
  const document = buildOpenApiDocument(options);
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(document, null, JSON_INDENT)}\n`);
  return outputPath;
}

if (import.meta.main) {
  const logger = workflowLogger(createServiceLogger(), 'docs', 'openapi');
  const written = await exportOpenApi();
  logger.info({ path: written }, 'openapi document written');
}
```

## 4. Wire package.json

Add two scripts to the app's `package.json` `scripts` object: `"db:migrate":
"bun run scripts/migrate.ts"` only with Postgres, and `"openapi:export":
"bun run scripts/export-openapi.ts"` always.

## 5. Verify

- Run the app's type check, such as its `check-types` script, which the
  example runs as `tsc --noEmit -p tsconfig.json`. Fix what it reports in the
  files this action wrote, and report anything it reports elsewhere.
- With Postgres, the first migration needs a table. Write the app's tables in
  `src/db/schema.ts`, then hand the user `drizzle-kit generate`, which writes
  `drizzle/`. Then `bun run db:migrate` applies it. The user runs both.
- Start the app and request `GET /health`. With an eager start, it answers 200
  once the start has succeeded. With a lazy start, it answers 200 `degraded`
  until the first route starts the runtime.
- Request `GET /health/ready` and `GET /health/live`. Both answer 200, before
  the first start too. With Postgres, stop the database after the start and
  request both again: ready answers 503 and live still answers 200.
- Report the files written, the answers the user gave, and anything the
  check left open.

