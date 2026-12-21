import type { ResolvedServiceConfig } from './schema.js';
import type { ServiceContext } from './types.js';
import type { HealthCheck, HealthCheckEntry, Logger } from '@open-tomato/service';
import type { Application } from 'express';

import { aggregateHealth, createHealthCheck } from '@open-tomato/service';

import { createControlRouter } from './control/routes.js';

/** The status `GET /health/ready` answers when the service should take traffic. */
const READY_HTTP_STATUS = 200;
/** The status `GET /health/ready` answers when it should not. */
const NOT_READY_HTTP_STATUS = 503;

/**
 * Builds the one readiness runner over the service's dependencies and
 * clients. A dependency counts towards readiness unless its `required` is
 * `false`; a client counts only when its `required` is `true`.
 *
 * @param config - Resolved service configuration; its `health` sets the
 *   checks' timeout and cache window.
 * @param logger - Where a check's failure and recovery are logged.
 * @returns The runner.
 */
function createReadinessCheck(config: ResolvedServiceConfig, logger: Logger): HealthCheck {
  const entries: HealthCheckEntry[] = [
    ...config.dependencies.map((target): HealthCheckEntry => ({ kind: 'dependency', target })),
    ...config.clients.map((target): HealthCheckEntry => ({ kind: 'client', target })),
  ];
  return createHealthCheck(entries, {
    timeoutMs: config.health.checkTimeoutMs,
    cacheMs: config.health.checkCacheMs,
    logger,
  });
}

/**
 * Mounts built-in routes: GET /health, GET /health/ready, GET /health/live
 * and ALL /_control/*.
 *
 * `/health/ready` runs the dependencies' and clients' checks through one
 * runner, built here, and answers the core's health report: 200 when it is
 * ready, 503 when not, with `Cache-Control: no-store`. `/health/live`
 * answers 200 `{ live: true }`. `/health` answers as it did on 2.x.
 *
 * The `/_control` router is mounted only when `config.control` is defined.
 * Every built-in route is mounted after core middleware but before
 * service-specific routes and the global error handler, and does not
 * inherit any user-auth middleware.
 *
 * Call it once the dependencies have started: the ready route reads the
 * service as started.
 *
 * @param app - Express application instance
 * @param config - Resolved service configuration
 * @param logger - Service logger; the readiness runner logs through it
 * @param ctx - Service context; its `identity` feeds the `/_control/status` response
 */
export function mountBuiltinRoutes(
  app: Application,
  config: ResolvedServiceConfig,
  logger: Logger,
  ctx: ServiceContext,
): void {
  const readiness = createReadinessCheck(config, logger);

  app.get('/health', (_req, res) => {
    const allDeps = [...config.dependencies, ...config.clients];
    const hasError = allDeps.some(d => d.status === 'error');
    if (hasError) {
      res.status(503).json({ status: 'error' });
    } else {
      res.json({ status: 'ok' });
    }
  });

  app.get('/health/ready', async (_req, res) => {
    const report = aggregateHealth(await readiness.run(), { started: true });
    res.set('Cache-Control', 'no-store');
    res.status(report.ready
      ? READY_HTTP_STATUS
      : NOT_READY_HTTP_STATUS).json(report);
  });

  app.get('/health/live', (_req, res) => {
    res.json({ live: true });
  });

  if (config.control) {
    app.use('/_control', createControlRouter(
      config.dependencies,
      config.clients,
      config.control,
      config.serviceId,
      ctx.identity,
    ));
  }
}
