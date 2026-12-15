import type { PostgresClient } from './postgres.js';
import type { QuotesApi } from './quotes-client.js';
import type { ServiceConfig } from '../config.js';
import type { Logger, Runtime, ServiceIdentity, TypedClient, TypedDependency } from '@open-tomato/service';

import { createRuntime, resolveIdentity } from '@open-tomato/service';
import { vercel } from '@open-tomato/service/detectors';

import { loadConfig } from '../config.js';

import { createServiceLogger, workflowLogger } from './logger.js';
import { createPostgresDependency, POOL_END_TIMEOUT_SECONDS } from './postgres.js';
import { createQuotesClient } from './quotes-client.js';

/**
 * The key the holder lives under on `globalThis`. `Symbol.for` reads the
 * process-wide registry, so every module copy Next.js loads finds the same
 * key and so the same runtime.
 */
export const RUNTIME_KEY = Symbol.for('open-tomato.next-hello.runtime');

/**
 * Milliseconds each dependency's stop gets: a second more than the Postgres
 * pool's own end timeout, so the pool closes its sockets before the runtime
 * reports it as timed out.
 */
export const STOP_TIMEOUT_MS = (POOL_END_TIMEOUT_SECONDS + 1) * 1_000;

/**
 * The example's runtime: the Postgres dependency under `deps.postgres`, then
 * the quotes client under `clients.quotes`.
 */
export type ServiceRuntime = Runtime<
  Readonly<Record<'postgres', TypedDependency<PostgresClient>>>,
  Readonly<Record<'quotes', TypedClient<QuotesApi>>>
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
 * Creates the example's runtime from its config: the Postgres dependency on
 * `DATABASE_URL` and the quotes client on `QUOTES_URL`. Each logs under its
 * own breadcrumb. Nothing starts until `ensureStarted()`.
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
    clients: { quotes: createQuotesClient({ baseUrl: config.QUOTES_URL }) },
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
