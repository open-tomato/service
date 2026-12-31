import type { ErrorFormatter, ErrorsConfig, Logger, ServiceIdentity } from '@open-tomato/service';
import type { ErrorRequestHandler } from 'express';

import { reportError } from '@open-tomato/service';

import { withoutRequestBody } from './body-error.js';

/**
 * The request's own logger, `req.log`, when it is one: an object with an
 * `error` function. pino-http sets it under `createService`, carrying the
 * trace id and `entryAt`; a bare app has none.
 */
function requestLogger(req: unknown): Logger | undefined {
  const log: unknown = (req as { log?: unknown }).log;
  return typeof log === 'object' && log !== null && typeof (log as { error?: unknown }).error === 'function'
    ? log as Logger
    : undefined;
}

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
 * and writes its one line, `{ err, status, code }`, through `req.log` when it
 * is a logger (pino-http's, under `createService`), and through `logger`
 * otherwise.
 *
 * An error a body parser raised is first replaced by {@link withoutRequestBody},
 * so neither the line, `errors.onError`, the formatter nor the host app is
 * handed the request's raw body. Every other error is passed on as thrown.
 *
 * An absorbed error is answered with the formatted status and body. An
 * escalated one (`errors.throwOnError: true`) goes to `next` as the same
 * object, for the host app's own error middleware. Once the response has
 * started, the error is reported the same way, no body is sent, and it goes to
 * `next`, so Express closes the connection.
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
  return (thrown, req, res, next) => {
    const err = withoutRequestBody(thrown);
    // `req.id` is pino-http's, set by `createService`; a bare app may not have it.
    const traceId: unknown = (req as { id?: unknown }).id;
    const outcome = reportError(err, {
      logger: requestLogger(req) ?? logger,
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
    // The status line is already out, so no body can be sent: Express closes the connection.
    if (res.headersSent) {
      next(err);
      return;
    }
    res.status(outcome.response.status).json(outcome.response.body);
  };
}
