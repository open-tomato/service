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
 * After a failed lazy start, the poll tries the start again. A try still
 * running reads `starting`, which the core counts as ready, so a database that
 * hangs instead of refusing answers 200 until that try fails. A failed eager
 * start is not retried: once `register()` throws, Next.js answers 500 on every
 * route until the process restarts.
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
