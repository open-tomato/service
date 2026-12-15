import { HEALTH_HTTP_STATUS } from '@open-tomato/service';

import { getRuntime } from '../../src/service/runtime.js';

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
