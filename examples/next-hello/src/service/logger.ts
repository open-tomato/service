import type { Logger as CoreLogger } from '@open-tomato/service';
import type { LogFormat, Logger, LogLevel } from '@open-tomato/service-logger';

import { inDomain, scoped, TRACE_ID_FIELD } from '@open-tomato/service';
import { createLogger } from '@open-tomato/service-logger';

import { SERVICE_ID } from '../config.js';

/** Where the logger writes: a stream with a `write`, and `isTTY` when it is a terminal. */
export interface LogStream {
  write(line: string): unknown;
  readonly isTTY?: boolean;
}

/** Options for {@link createServiceLogger}; every one has a default. */
export interface ServiceLoggerOptions {
  /** The stream records go to. Defaults to `process.stdout`. */
  readonly stream?: LogStream;
  /** The least level written. Defaults to `LOG_LEVEL`, then `info`. */
  readonly level?: LogLevel;
}

/**
 * Picks the record format for a stream: a terminal line when the stream is a
 * TTY, pino's JSON record on a pipe or a file, as a log collector reads it.
 */
export function formatFor(stream: LogStream): LogFormat {
  return stream.isTTY === true
    ? 'terminal'
    : 'json';
}

/**
 * Creates the example's root logger, named after the service: JSON on a
 * pipe, a drawn line at a terminal.
 */
export function createServiceLogger(options: ServiceLoggerOptions = {}): Logger {
  const stream = options.stream ?? process.stdout;
  return createLogger(SERVICE_ID, {
    ...(options.level === undefined
      ? {}
      : { level: options.level }),
    channels: [{ stream, format: formatFor(stream) }],
  });
}

/**
 * Returns a child of `logger` whose records carry `domain` and `scope`, the
 * breadcrumb of one file's workflow.
 */
export function workflowLogger(logger: CoreLogger, domain: string, scope: string): CoreLogger {
  return scoped(inDomain(logger, domain), scope);
}

/** Returns a child of `logger` whose records carry the request's `traceId`. */
export function requestLogger(logger: CoreLogger, traceId: string): CoreLogger {
  return logger.child({ [TRACE_ID_FIELD]: traceId });
}
