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
