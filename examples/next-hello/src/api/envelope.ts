import type { ErrorsConfig, Logger, ServiceIdentity } from '@open-tomato/service';

import { AppError, CircuitOpenError, isTraceId, reportError } from '@open-tomato/service';

import { requestLogger } from '../service/logger.js';
import { getIdentity, getRuntime } from '../service/runtime.js';

/** A route's answer when it succeeded. */
export interface SuccessEnvelope<T> {
  readonly success: true;
  readonly data: T;
}

/** A route's answer when it failed: a name and a message safe to show the caller. */
export interface FailureEnvelope {
  readonly success: false;
  readonly error: { readonly name: string; readonly message: string };
}

/** The name a failure answers with when the error is not one of the core's classes. */
export const GENERIC_ERROR_NAME = 'Error';

/** The header a caller's trace id is read from, as the Express adapter reads it. */
export const REQUEST_ID_HEADER = 'x-request-id';

/**
 * The service's `errors` option, the one place to add `onError`, a `format`
 * or `throwOnError`. Empty in the example: every error is absorbed and
 * answered with the core's default formatter.
 */
export const SERVICE_ERRORS: ErrorsConfig = {};

/**
 * Answers `data` in the success envelope, `{ success: true, data }`.
 *
 * @param data - The route's result, serialisable as JSON.
 * @param init - The status and headers; 200 when absent.
 */
export function ok<T>(data: T, init?: ResponseInit): Response {
  const body: SuccessEnvelope<T> = { success: true, data };
  return Response.json(body, init);
}

/** What {@link answerError} reads from the holder unless it is given it. */
export interface AnswerErrorOptions {
  /** The logger the error's line is written to; the runtime's when absent. */
  readonly logger?: Logger;
  /** The `errors` option; {@link SERVICE_ERRORS} when absent. */
  readonly errors?: ErrorsConfig;
  /** The service identity; the holder's when absent. */
  readonly identity?: ServiceIdentity;
}

/** The name of a core error class the error is an instance of, else {@link GENERIC_ERROR_NAME}. */
function errorName(error: unknown): string {
  return error instanceof AppError || error instanceof CircuitOpenError
    ? error.name
    : GENERIC_ERROR_NAME;
}

/** The request's trace id: its `x-request-id` when the core accepts it, else a new UUID. */
function traceIdOf(request: Request): string {
  const header = request.headers.get(REQUEST_ID_HEADER);
  return isTraceId(header)
    ? header
    : crypto.randomUUID();
}

/**
 * A route's `catch`: reports `error` through the core's `reportError`, then
 * answers it in the failure envelope. The report's context is
 * `transport: 'http'`, the request's method and path, its trace id and the
 * service identity, so `errors.onError` is called once with all four, and
 * the one log line carries the trace id.
 *
 * An absorbed error answers the formatted response's status, with the name
 * of the core error class it is (a generic name for any other error) and the
 * response's message, which for a 5xx is the core's generic text, never the
 * error's own.
 *
 * @param error - What the route's `try` threw.
 * @param request - The request the route was answering.
 * @param options - The logger, `errors` and identity, when not the holder's.
 * @returns The failure envelope, for an absorbed error.
 * @throws The error itself, unchanged, when `errors.throwOnError` escalates it;
 *   `ConfigError` when the holder is needed and env is bad.
 */
export async function answerError(error: unknown, request: Request, options: AnswerErrorOptions = {}): Promise<Response> {
  const traceId = traceIdOf(request);
  const identity = options.identity ?? await getIdentity();
  const outcome = reportError(error, {
    logger: requestLogger(options.logger ?? getRuntime().logger, traceId),
    errors: options.errors ?? SERVICE_ERRORS,
    context: {
      transport: 'http',
      entry: { method: request.method, path: new URL(request.url).pathname },
      traceId,
      identity,
    },
  });
  if (outcome.kind === 'escalated') {
    throw outcome.error;
  }
  const body: FailureEnvelope = {
    success: false,
    error: { name: errorName(error), message: outcome.response.body.message },
  };
  return Response.json(body, { status: outcome.response.status });
}
