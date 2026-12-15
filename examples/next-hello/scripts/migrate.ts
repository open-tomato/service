import type { ConfigEnv } from '../src/config.js';
import type { Logger } from '@open-tomato/service';

import { join } from 'node:path';

import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';

import { ConfigError, ServiceConfigSchema } from '../src/config.js';
import { createServiceLogger, workflowLogger } from '../src/service/logger.js';
import { faultCode } from '../src/service/postgres.js';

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
