import { BaseServiceConfigSchema } from '@open-tomato/service';
import { z } from 'zod';

/** The service's id, as the runtime and the logs report it. */
export const SERVICE_ID = 'next-hello';

/**
 * The example's env contract: the core's base config, extended with the
 * three keys read from env.
 *
 * - `DATABASE_URL` — the Postgres connection string, a `postgres:` or
 *   `postgresql:` URL
 * - `QUOTES_URL` — the base URL of the quotes API, `http:` or `https:`
 * - `START_MODE` — `eager` starts the dependencies in `register()`, `lazy`
 *   on the first request; defaults to `eager`
 */
export const ServiceConfigSchema = BaseServiceConfigSchema.extend({
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  QUOTES_URL: z.url({ protocol: /^https?$/ }),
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
    QUOTES_URL: env['QUOTES_URL'],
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
