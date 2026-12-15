/** The `NEXT_RUNTIME` value Next.js sets when it loads this file for the Node runtime. */
export const NODE_RUNTIME = 'nodejs';

/**
 * Next.js calls this once per server instance, before the first request.
 * Under the Node runtime, with `START_MODE` of `eager`, it awaits the shared
 * runtime's `ensureStarted()`, so the dependencies are up before traffic;
 * with `lazy` it starts nothing and the first route to await
 * `ensureStarted()` starts them. Under any other runtime it does nothing.
 *
 * The config and the runtime holder are imported inside the Node branch, so
 * the edge bundle of this file carries neither.
 *
 * @throws `ConfigError` naming the bad env keys, in either mode; in `eager`
 *   mode, the failing dependency's error too, which Next.js rethrows, so the
 *   server does not boot.
 */
export async function register(): Promise<void> {
  if (process.env['NEXT_RUNTIME'] !== NODE_RUNTIME) {
    return;
  }
  const { loadConfig } = await import('./src/config.js');
  if (loadConfig(process.env).START_MODE === 'lazy') {
    return;
  }
  const { ensureStarted } = await import('./src/service/runtime.js');
  await ensureStarted();
}
