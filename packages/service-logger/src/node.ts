/**
 * @module node
 * Node.js entry point for `@open-tomato/service-logger`. Provides structured pino
 * logging and pino-http middleware suited for server-side services and MCPs.
 * Do not import this module from browser bundles — use the `browser` entry
 * instead (resolved automatically via the `browser` export condition).
 */
import type { Decorator } from './decorators.js';
import type { Logger, LogChannel, LoggerOptions, LogDestination, LogFormat, LogLevel, HttpLoggerOptions } from './types.js';
import type { CompiledFilter, Logger as CoreLogger, LogFilter } from '@open-tomato/service';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { HttpLogger } from 'pino-http';

import { randomUUID } from 'node:crypto';
import process from 'node:process';

import { applyFilter, compileFilter, isTraceId, TRACE_ID_FIELD, withFilter } from '@open-tomato/service';
import pino from 'pino';
import { pinoHttp } from 'pino-http';

import { json, terminal } from './decorators.js';

/** The values `LOG_FORMAT` may hold; any other value is ignored. */
const LOG_FORMATS: ReadonlySet<string> = new Set<LogFormat>(['terminal', 'json']);

function isLogFormat(value: string | undefined): value is LogFormat {
  return value !== undefined && LOG_FORMATS.has(value);
}

/** The process stream a destination names, looked up when called. */
function streamFor(destination: LogDestination): typeof process.stdout | typeof process.stderr {
  return destination === 'stderr'
    ? process.stderr
    : process.stdout;
}

/**
 * Pick the format: the `format` option, then `LOG_FORMAT`, then the legacy
 * `pretty` option, then whether the chosen destination is a TTY.
 */
function pickFormat(options: LoggerOptions | undefined, destination: LogDestination): LogFormat {
  if (options?.format !== undefined) return options.format;
  const fromEnv = process.env['LOG_FORMAT'];
  if (isLogFormat(fromEnv)) return fromEnv;
  if (options?.pretty !== undefined) {
    return options.pretty
      ? 'terminal'
      : 'json';
  }
  return streamFor(destination).isTTY === true
    ? 'terminal'
    : 'json';
}

/** The decorator a channel's format names; a function is its own. */
function decoratorFor(format: LogFormat | Decorator): Decorator {
  if (typeof format === 'function') return format;
  return format === 'terminal'
    ? terminal
    : json;
}

/**
 * A synchronous stream that writes each pino line to a channel's stream,
 * through the channel's decorator. A process stream and its `write` are
 * looked up on every write, so a later swap of `process.stdout.write` or
 * `process.stderr.write` is honoured.
 */
function channelStream(channel: LogChannel): pino.DestinationStream {
  const decorate = decoratorFor(channel.format);
  const { stream } = channel;
  return {
    write: (line: string) => {
      const target = typeof stream === 'string'
        ? streamFor(stream)
        : stream;
      target.write(decorate(line));
    },
  };
}

/** A level's number, `silent` being above every other. */
function levelValue(level: LogLevel): number {
  return level === 'silent'
    ? Infinity
    : pino.levels.values[level] ?? Infinity;
}

/**
 * The channels as one `pino.multistream`, each entry's level set explicitly
 * (the channel's, else the logger's, since multistream would default a
 * level-less entry to `info`), and the least of those levels, which the
 * logger must run at for every channel to see its records.
 */
function multiChannel(
  channels: readonly LogChannel[],
  loggerLevel: LogLevel,
): { stream: pino.MultiStreamRes<LogLevel>, level: LogLevel } {
  const entries = channels.map(channel => ({
    stream: channelStream(channel),
    level: channel.level ?? loggerLevel,
  }));
  const level = entries.reduce<LogLevel | undefined>(
    (least, entry) => least === undefined || levelValue(entry.level) < levelValue(least)
      ? entry.level
      : least,
    undefined,
  ) ?? loggerLevel;
  return { stream: pino.multistream(entries), level };
}

/** The longest `text` an error link carries; a longer one is cut. */
const MAX_ERROR_TEXT = 1000;

/** pino's own test of an error: an object whose `message` is a string. */
function isErrorLike(value: unknown): value is { message: string, cause?: unknown } {
  return typeof value === 'object'
    && value !== null
    && typeof (value as { message?: unknown }).message === 'string';
}

/**
 * The text of one live error link: its own `toString()`, else
 * `Error.prototype.toString`, when that throws or returns a non-string, cut
 * to {@link MAX_ERROR_TEXT} characters. `undefined` when both throw.
 */
function errorText(link: object): string | undefined {
  let text: unknown;
  try {
    text = link.toString();
  }
  catch {
    text = undefined;
  }
  if (typeof text !== 'string') {
    try {
      text = Error.prototype.toString.call(link);
    }
    catch {
      return undefined;
    }
  }
  return (text as string).slice(0, MAX_ERROR_TEXT);
}

/**
 * The `err` serializer: pino's `errWithCause`, then `text` on each link of
 * the serialized cause chain, taken from the live error beside it while it
 * is still an object. A thrown value that is not an object becomes
 * `{ message, text }`, both `String(value)`; an object pino does not
 * serialize is copied before `text` is set, so the caller's object is never
 * written to.
 *
 * @param value - Whatever was logged under `err`.
 * @returns The serialized error, each object link carrying `text`.
 */
function serializeError(value: unknown): unknown {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
    const text = String(value).slice(0, MAX_ERROR_TEXT);
    return { message: String(value), text };
  }
  const serialized: unknown = pino.stdSerializers.errWithCause(value as Error);
  if (serialized === value) {
    return { ...(value as object), text: errorText(value) };
  }
  let live: unknown = value;
  let link: unknown = serialized;
  while (typeof live === 'object' && live !== null && typeof link === 'object' && link !== null && link !== live) {
    (link as { text?: string }).text = errorText(live);
    const next: unknown = (live as { cause?: unknown }).cause;
    if (!isErrorLike(next)) break;
    live = next;
    link = (link as { cause?: unknown }).cause;
  }
  return serialized;
}

/**
 * The `err` serializer for a logger with a root filter: {@link serializeError},
 * then the root rules on `{ err: <serialized> }`, so a pattern reaches
 * `message`, `stack` and `text` and a path such as `err.details.token`
 * reaches the key it names. The allow list is not applied.
 */
function filteredErrorSerializer(rules: CompiledFilter): (value: unknown) => unknown {
  return value => applyFilter(rules, { err: serializeError(value) })['err'];
}

/**
 * The root filter over a pino logger: the core's {@link withFilter}, with a
 * `level` that reads and writes pino's own, and a `child` that filters the
 * bindings, binds them on pino's child and wraps that child the same way, so
 * every child keeps a `level` too.
 */
function withRootFilter(inner: pino.Logger, filter: LogFilter, compiled: CompiledFilter): Logger {
  const wrapper = withFilter(inner as unknown as CoreLogger, filter);
  if (wrapper === (inner as unknown as CoreLogger)) return inner as unknown as Logger;
  Object.defineProperty(wrapper, 'level', {
    get: () => inner.level,
    set: (value: LogLevel) => {
      inner.level = value;
    },
    enumerable: true,
    configurable: true,
  });
  Object.defineProperty(wrapper, 'child', {
    value: (bindings: Record<string, unknown>) => withRootFilter(
      inner.child(Object.freeze(applyFilter(compiled, bindings))),
      filter,
      compiled,
    ),
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return wrapper as unknown as Logger;
}

/**
 * Create a named pino logger bound to the given service name.
 *
 * @param name - Service identifier attached to every log entry as `service`.
 * @param options - Optional configuration overrides (level, context, format,
 *   destination, channels, filter).
 * @returns A {@link Logger} instance configured for Node.js output: pino's
 *   own logger, or, with a `filter` holding a rule or an allow list, a
 *   wrapper that filters every call and child and whose `level` reads and
 *   writes pino's.
 * @throws {TypeError} When `channels` is passed with `destination` or
 *   `format`, or when `filter` is malformed, as `compileFilter` throws.
 *
 * @example
 * ```ts
 * const logger = createLogger('my-service', { level: 'debug', format: 'json' });
 * logger.info({ requestId: '123' }, 'handling request');
 * ```
 */
export function createLogger(name: string, options?: LoggerOptions): Logger {
  const level: LogLevel = options?.level ?? (process.env['LOG_LEVEL'] as LogLevel) ?? 'info';
  const filter = options?.filter;
  const compiled = filter === undefined
    ? undefined
    : compileFilter(filter);
  const errRules = compiled === undefined || compiled.rules.length === 0
    ? undefined
    : compileFilter({ rules: filter?.rules });
  const pinoOptions: pino.LoggerOptions = {
    level,
    base: { service: name, ...options?.context },
    serializers: {
      err: errRules === undefined
        ? serializeError
        : filteredErrorSerializer(errRules),
    },
  };

  let logger: pino.Logger;
  if (options?.channels !== undefined) {
    if (options.destination !== undefined || options.format !== undefined) {
      throw new TypeError('createLogger: pass `channels` or `destination` and `format`, not both');
    }
    const multi = multiChannel(options.channels, level);
    logger = pino({ ...pinoOptions, level: multi.level }, multi.stream);
  }
  else {
    const destination: LogDestination = options?.destination ?? 'stdout';
    const channel = channelStream({ stream: destination, format: pickFormat(options, destination) });
    logger = pino(pinoOptions, channel);
  }

  return filter === undefined || compiled === undefined
    ? logger as unknown as Logger
    : withRootFilter(logger, filter, compiled);
}

/** Header paths redacted from HTTP log entries by default. */
const DEFAULT_REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
];

/** URL prefixes for which HTTP request/response logging is skipped by default. */
const DEFAULT_IGNORE_ROUTES = ['/_health', '/_control'];

/**
 * Create a pino-http Express/Connect middleware that logs incoming requests and
 * outgoing responses.
 *
 * **Trace-id propagation:** The middleware takes the `x-request-id` header as
 * the request id when `isTraceId` from `@open-tomato/service` accepts it
 * (`[A-Za-z0-9._:-]{1,64}`); otherwise it generates a `crypto.randomUUID()`
 * value. The id is exposed as `req.id`, and `req.log` binds only that id, as
 * `traceId` (`quietReqLogger`), so a crumb logged through it carries no `req`.
 * The completion line carries `req`, `res` and `responseTime` under the same
 * `traceId`.
 *
 * **Redaction:** Sensitive headers (`authorization`, `cookie`, `x-api-key`) are
 * redacted by default. Additional paths can be passed via `options.redact` or
 * the `LOG_REDACT` environment variable (comma-separated list).
 *
 * **Route ignoring:** Requests to `/_health` and `/_control` are silently
 * skipped. Supply `options.ignoreRoutes` to extend this list.
 *
 * @param options - Optional configuration overrides.
 * @returns A pino-http middleware function compatible with Express.
 *
 * @example
 * ```ts
 * app.use(createHttpLogger({ ignoreRoutes: ['/metrics'] }));
 * ```
 */
export function createHttpLogger(options?: HttpLoggerOptions): HttpLogger<IncomingMessage, ServerResponse<IncomingMessage>, never> {
  const envRedact = process.env['LOG_REDACT']
    ? process.env['LOG_REDACT'].split(',')
    : [];
  const optionsRedact = options?.redact ?? [];
  const ignoreRoutes = options?.ignoreRoutes
    ? [...DEFAULT_IGNORE_ROUTES, ...options.ignoreRoutes]
    : DEFAULT_IGNORE_ROUTES;

  return pinoHttp({
    logger: options?.logger as pino.Logger | undefined,
    redact: [...DEFAULT_REDACT_PATHS, ...optionsRedact, ...envRedact],
    genReqId: (req) => {
      const header = req.headers['x-request-id'];
      return isTraceId(header)
        ? header
        : randomUUID();
    },
    quietReqLogger: true,
    customAttributeKeys: { reqId: TRACE_ID_FIELD },
    autoLogging: { ignore: (req) => ignoreRoutes.some((r) => (req.url ?? '').startsWith(r)) },
  });
}

export type { Logger, LogLevel, LogContext, LogDestination, LogFormat, LoggerOptions, HttpLoggerOptions } from './types.js';
export type { LogChannel } from './types.js';
export type { Decorator } from './decorators.js';
export { json, terminal } from './decorators.js';
