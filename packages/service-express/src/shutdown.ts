import type { Dependency, Logger } from '@open-tomato/service';
import type { Server } from 'http';

/**
 * Closes the HTTP server, then stops all dependencies in reverse order. Never
 * exits the process.
 *
 * @param server - The HTTP server to close.
 * @param dependencies - Dependencies to stop, in registration order (reversed internally).
 * @param logger - Logger for shutdown events.
 * @param drainTimeout - Milliseconds to wait for connections to drain before forcing close.
 */
async function drainAndStop(
  server: Server,
  dependencies: Dependency[],
  logger: Logger,
  drainTimeout: number,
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
}

/**
 * Gracefully stops the HTTP server and all dependencies in reverse order,
 * then exits the process with `exitCode`.
 *
 * Closes the server to stop accepting new connections, then waits up to
 * `drainTimeout` ms for existing connections to drain before force-closing.
 * Dependencies are stopped in reverse of the order they were provided. One that
 * fails to stop is logged, and changes neither the order nor the exit code.
 *
 * An exception that lands during the stop does not change `exitCode` here. With
 * the handlers of `registerShutdown` installed, it starts their shutdown
 * alongside, and the process exits with the code of whichever ends first.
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
  await drainAndStop(server, dependencies, logger, drainTimeout);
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
 * one. The exit code is read when that shutdown is done, so an exception at any
 * point of it makes the process exit 1, and no signal turns that back into a 0.
 *
 * In `NODE_ENV=test` mode, `process.exit` is suppressed, as in `gracefulStop`.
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
  let exitCode = 0;
  const once = (signal: string) => async () => {
    if (shutting) return;
    shutting = true;
    logger.info({ signal }, 'shutdown initiated');
    await drainAndStop(server, dependencies, logger, drainTimeout);
    if (process.env.NODE_ENV === 'test') return;
    // One turn of the event loop, so an error raised in the last tick of the
    // last stop() reaches the handler below before the code is read.
    await new Promise<void>(resolve => setImmediate(resolve));
    process.exit(exitCode);
  };
  process.once('SIGTERM', once('SIGTERM'));
  process.once('SIGINT', once('SIGINT'));
  process.on('uncaughtException', (err) => {
    exitCode = 1;
    logger.error({ err }, 'uncaught exception — shutting down');
    once('uncaughtException')();
  });
}
