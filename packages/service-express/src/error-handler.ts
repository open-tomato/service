import type { ErrorFormatter, ErrorsConfig, Logger, ServiceIdentity } from '@open-tomato/service';
import type { ErrorRequestHandler } from 'express';

import { reportError } from '@open-tomato/service';

/** What `createService` hands {@link createErrorHandler}: the service's error settings. */
export interface ErrorHandlerOptions {
  /** The service's `errors` option: `onError`, `format` and `throwOnError`. */
  readonly errors?: ErrorsConfig;
  /**
   * The formatter used when `errors.format` is absent. The alias of
   * `errors.format`, which wins when both are set; it goes in the next major.
   */
  readonly formatError?: ErrorFormatter;
  /** The identity of the service, passed to `errors.onError`. */
  readonly identity?: ServiceIdentity;
}

/**
 * The error handler `createService` mounts after every route. Each error goes
 * through the core's `reportError` with the HTTP context: transport `http`,
 * the request's method and path, its trace id (`req.id`, when a string) and
 * the service's identity. `reportError` formats it, calls `errors.onError`
 * and writes its one line, `{ err, status, code }`, through `logger`.
 *
 * An absorbed error is answered with the formatted status and body. An
 * escalated one (`errors.throwOnError: true`) goes to `next` as the same
 * object, for the host app's own error middleware. Once the response has
 * started, the error goes to `next` with no line, and Express closes the
 * connection.
 *
 * @param logger - The service logger.
 * @param formatOrOptions - A formatter, as `formatError`; or the service's
 *   {@link ErrorHandlerOptions}. When absent, the core's `toErrorResponse`.
 */
export function createErrorHandler(
  logger: Logger,
  formatOrOptions?: ErrorFormatter | ErrorHandlerOptions,
): ErrorRequestHandler {
  const options: ErrorHandlerOptions = typeof formatOrOptions === 'function'
    ? { formatError: formatOrOptions }
    : formatOrOptions ?? {};
  const { errors, formatError, identity } = options;
  return (err, req, res, next) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    // `req.id` is pino-http's, set by `createService`; a bare app may not have it.
    const traceId: unknown = (req as { id?: unknown }).id;
    const outcome = reportError(err, {
      logger,
      ...(errors === undefined
        ? {}
        : { errors }),
      ...(formatError === undefined
        ? {}
        : { formatFallback: formatError }),
      context: {
        transport: 'http',
        entry: { method: req.method, path: req.path },
        ...(typeof traceId === 'string'
          ? { traceId }
          : {}),
        ...(identity === undefined
          ? {}
          : { identity }),
      },
    });
    if (outcome.kind === 'escalated') {
      next(outcome.error);
      return;
    }
    res.status(outcome.response.status).json(outcome.response.body);
  };
}
