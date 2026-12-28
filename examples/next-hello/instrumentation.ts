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
