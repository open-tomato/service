import type { ErrorFormatter, ErrorResponse } from './error-response.js';
import type { ServiceIdentity } from './identity.js';
import type { Logger } from './logger.js';

import { toErrorResponse } from './error-response.js';
import { markEscalated } from './escalation.js';

/** What a service does with an error it answers: the `errors` option. */
export interface ErrorsConfig {
  /**
   * Called once per error, after it is formatted. A returned promise is not
   * awaited; a throw or a rejection is logged as `onError failed` and dropped.
   */
  readonly onError?: (error: unknown, ctx: ErrorContext) => void | Promise<void>;
  /** Turns the error into the response; {@link toErrorResponse} when absent. */
  readonly format?: ErrorFormatter;
  /** When `true`, the error is escalated: rethrown unchanged instead of absorbed. */
  readonly throwOnError?: boolean;
}

/** What {@link ErrorsConfig.onError} is told about the error it is called for. */
export interface ErrorContext {
  /** The trace id of the request or call that failed, when it has one. */
  readonly traceId?: string;
  /** The identity of the service that answered. */
  readonly identity?: ServiceIdentity;
  /** The transport the error was answered on. */
  readonly transport: 'http' | 'mcp';
  /** Where the error was thrown: an HTTP method and path, or an MCP tool. */
  readonly entry: { readonly method: string; readonly path: string } | { readonly tool: string };
  /** The status of the response. */
  readonly status: number;
  /** The code of the response body. */
  readonly code: string;
}

/**
 * What {@link reportError} decided. An absorbed error is answered with
 * `response`; an escalated one is rethrown by the adapter as `error`, the
 * same object it was given.
 */
export type ReportOutcome =
  | { readonly kind: 'absorbed'; readonly response: ErrorResponse }
  | { readonly kind: 'escalated'; readonly error: unknown; readonly response: ErrorResponse };

/** The message of the line written for an escalated error. */
const ESCALATING_MESSAGE = 'escalating as configured';

/** The message of the line written when `onError` throws or rejects. */
const HOOK_FAILED_MESSAGE = 'onError failed';

/** The status from which an absorbed error is logged at `error` rather than `warn`. */
const SERVER_ERROR_STATUS = 500;

/** Whether a value has a callable `then`, so it can be handed to `Promise.resolve`. */
function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return typeof value === 'object'
    && value !== null
    && typeof (value as { then?: unknown }).then === 'function';
}

/** Step 1: the response, from the first formatter there is, or `toErrorResponse` when it throws. */
function format(error: unknown, formatter: ErrorFormatter): { response: ErrorResponse; status: number; code: string } {
  try {
    const response = formatter(error);
    return { response, status: response.status, code: response.body.code };
  } catch {
    const response = toErrorResponse(error);
    return { response, status: response.status, code: response.body.code };
  }
}

/** Writes the one `onError failed` line, never throwing. */
function warnHookFailure(logger: Logger, hookError: unknown): void {
  try {
    logger.warn({ err: hookError }, HOOK_FAILED_MESSAGE);
  } catch {
    // A logger that throws cannot be told; the response still goes out.
  }
}

/** Step 2: calls `onError` once, without awaiting it and without letting it throw. */
function callHook(logger: Logger, onError: ErrorsConfig['onError'], error: unknown, ctx: ErrorContext): void {
  if (onError === undefined) return;
  try {
    const result: unknown = onError(error, ctx);
    if (isPromiseLike(result)) {
      Promise.resolve(result).catch((hookError: unknown) => {
        warnHookFailure(logger, hookError);
      });
    }
  } catch (hookError) {
    warnHookFailure(logger, hookError);
  }
}

/**
 * Reports an error a transport is about to answer, in four steps, and says
 * whether to answer it or rethrow it. It is synchronous and never throws.
 *
 * 1. Formats it with `errors.format`, else `formatFallback`, else
 *    {@link toErrorResponse}, falling back to `toErrorResponse` when the
 *    formatter throws.
 * 2. Calls `errors.onError` once with the context, `status` and `code`.
 *    A returned promise is not awaited. A throw or a rejection writes one
 *    `warn` line, `onError failed`, with the hook's error under `err`.
 * 3. Writes the one line for the error, with `{ err, status, code }`: an
 *    absorbed error at `error` from status 500 and at `warn` below it, with
 *    the body's message; an escalated one at `warn`, with the message
 *    `escalating as configured`.
 * 4. Escalated when `errors.throwOnError` is `true`: marks the error, so
 *    `isEscalated` reads `true` for it, and returns it as the same object.
 *    Otherwise absorbed.
 *
 * A logger that throws is ignored: the outcome still comes back.
 *
 * @param error - Anything thrown.
 * @param options.logger - The logger the one line for the error is written to.
 * @param options.errors - The service's `errors` option.
 * @param options.formatFallback - The formatter used when `errors.format` is absent, such as an adapter's own.
 * @param options.context - Where the error happened; `status` and `code` are added from the response.
 * @returns The outcome, with the response either way.
 */
export function reportError(error: unknown, options: {
  readonly logger: Logger;
  readonly errors?: ErrorsConfig;
  readonly formatFallback?: ErrorFormatter;
  readonly context: Omit<ErrorContext, 'status' | 'code'>;
}): ReportOutcome {
  const { logger, errors, formatFallback, context } = options;
  const escalate = errors?.throwOnError === true;

  const { response, status, code } = format(error, errors?.format ?? formatFallback ?? toErrorResponse);

  callHook(logger, errors?.onError, error, { ...context, status, code });

  try {
    const fields = { err: error, status, code };
    if (escalate) logger.warn(fields, ESCALATING_MESSAGE);
    else if (status >= SERVER_ERROR_STATUS) logger.error(fields, response.body.message);
    else logger.warn(fields, response.body.message);
  } catch {
    // A logger that throws cannot be told; the response still goes out.
  }

  if (!escalate) return { kind: 'absorbed', response };
  markEscalated(error);
  return { kind: 'escalated', error, response };
}
