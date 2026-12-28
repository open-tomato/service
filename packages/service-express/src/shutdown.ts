import type { Dependency, Logger } from '@open-tomato/service';
import type { Server } from 'http';

/**
 * Gracefully stops the HTTP server and all dependencies in reverse order,
 * then exits the process with `exitCode`.
 *
 * Closes the server to stop accepting new connections, then waits up to
 * `drainTimeout` ms for existing connections to drain before force-closing.
 * Dependencies are stopped in reverse of the order they were provided. One that
 * fails to stop is logged, and changes neither the order nor the exit code.
 *
 * In `NODE_ENV=test` mode, `process.exit` is suppressed so tests can assert
 * without the process terminating.
 *
 * @param server - The HTTP server to close.
 * @param dependencies - Dependencies to stop, in registration order (reversed internally).
 * @param logger - Logger for shutdown events.
 * @param drainTimeout - Milliseconds to wait for connections to drain before forcing close.
 * @param exitCode - The process exit code once everything has stopped; `0` by default.
 */
export async function gracefulStop(
  server: Server,
  dependencies: Dependency[],
  logger: Logger,
  drainTimeout = 10_000,
  exitCode = 0,
): Promise<void> {
  logger.info('shutdown: stopping new connections');
  // Armed before waiting: close() resolves only once every open connection
  // has ended, so a timer set after it could never fire.
  const forceClose = setTimeout(() => {
    logger.warn('shutdown: drain timeout reached — forcing close');
    server.closeAllConnections();
  }, drainTimeout);
  await new Promise<void>(resolve => server.close(() => resolve()));
  clearTimeout(forceClose);

  for (const dep of [...dependencies].reverse()) {
    try {
      await dep.stop();
      logger.info({ dep: dep.name }, 'dependency stopped');
    } catch {
      logger.error({ dep: dep.name }, 'dependency stop failed');
    }
  }

  if (process.env.NODE_ENV !== 'test') process.exit(exitCode);
}

/**
 * Registers `SIGTERM`, `SIGINT`, and `uncaughtException` handlers that trigger
 * a single graceful shutdown sequence.
 *
 * `SIGTERM` and `SIGINT` exit 0 once the shutdown is done. An uncaught exception
 * is logged as the error itself, under `err`, and exits 1 after the same shutdown.
 *
 * The `shutting` flag keeps it to one shutdown: only the first trigger starts
 * one, and that trigger sets the exit code.
 *
 * @param server - The HTTP server to shut down.
 * @param dependencies - Dependencies to stop on shutdown.
 * @param logger - Logger for shutdown events.
 * @param drainTimeout - Milliseconds to wait for connections to drain before forcing close.
 */
export function registerShutdown(
  server: Server,
  dependencies: Dependency[],
  logger: Logger,
  drainTimeout: number,
): void {
  let shutting = false;
  const once = (signal: string, exitCode = 0) => async () => {
    if (shutting) return;
    shutting = true;
    logger.info({ signal }, 'shutdown initiated');
    await gracefulStop(server, dependencies, logger, drainTimeout, exitCode);
  };
  process.once('SIGTERM', once('SIGTERM'));
  process.once('SIGINT', once('SIGINT'));
  process.on('uncaughtException', (err) => {
    logger.error({ err }, 'uncaught exception — shutting down');
    once('uncaughtException', 1)();
  });
}
