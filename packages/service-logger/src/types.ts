/**
 * @module types
 * Shared type definitions for `@open-tomato/service-logger`. This module contains
 * only type exports and zero runtime code, making it safe to import from
 * both the node and browser entries without side effects or bundle bloat.
 */
import type { Decorator } from './decorators.js';
import type { LogFilter } from '@open-tomato/service';

/**
 * Supported log severity levels, matching pino's level names.
 * Use `'silent'` to suppress all output.
 */
export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal' | 'silent';

/**
 * How the node entry writes a record: `'terminal'` draws a line for a person,
 * `'json'` writes pino's JSON record unchanged.
 */
export type LogFormat = 'terminal' | 'json';

/**
 * The process stream the node entry writes records to. The browser entry
 * ignores it.
 */
export type LogDestination = 'stdout' | 'stderr';

/**
 * One place the node entry writes every record to, drawn in its own way.
 * The browser entry ignores channels.
 */
export interface LogChannel {
  /**
   * Where the lines go: `'stdout'` or `'stderr'`, looked up on every write,
   * or any object with a `write(line)`, called once per record.
   */
  stream: LogDestination | { write(line: string): unknown }
  /**
   * How each record is drawn: `'terminal'`, `'json'`, or a {@link Decorator}
   * that turns pino's JSON line into the text written.
   */
  format: LogFormat | Decorator
  /**
   * The least level this channel writes. Defaults to the logger's own
   * `level`.
   */
  level?: LogLevel
}

/**
 * Arbitrary structured key-value pairs that can be attached to log entries
 * as contextual metadata (e.g. `requestId`, `userId`, `tenantId`).
 */
export type LogContext = Record<string, unknown>;

/**
 * Minimal structured logger interface implemented by both the node and browser
 * entries. Mirrors the pino logger API surface used across the monorepo so
 * consumers can reference this type without depending on pino directly.
 */
export interface Logger {
  /** Log a message at `trace` level with an optional structured object. */
  trace(obj: object, msg?: string): void
  /** Log a plain message at `trace` level. */
  trace(msg: string): void
  /** Log a message at `debug` level with an optional structured object. */
  debug(obj: object, msg?: string): void
  /** Log a plain message at `debug` level. */
  debug(msg: string): void
  /** Log a message at `info` level with an optional structured object. */
  info(obj: object, msg?: string): void
  /** Log a plain message at `info` level. */
  info(msg: string): void
  /** Log a message at `warn` level with an optional structured object. */
  warn(obj: object, msg?: string): void
  /** Log a plain message at `warn` level. */
  warn(msg: string): void
  /** Log a message at `error` level with an optional structured object. */
  error(obj: object, msg?: string): void
  /** Log a plain message at `error` level. */
  error(msg: string): void
  /** Log a message at `fatal` level with an optional structured object. */
  fatal(obj: object, msg?: string): void
  /** Log a plain message at `fatal` level. */
  fatal(msg: string): void
  /**
   * Create a child logger that inherits the current logger's settings and
   * merges the provided `bindings` into every log entry it produces.
   */
  child(bindings: Record<string, unknown>): Logger
  /** The active minimum log level; entries below this level are suppressed. */
  level: LogLevel
}

/**
 * Options accepted by {@link createLogger} to customise the logger instance.
 */
export interface LoggerOptions {
  /**
   * Minimum log level. Defaults to the `LOG_LEVEL` environment variable when
   * present, otherwise falls back to `'info'`.
   */
  level?: LogLevel
  /**
   * Static key-value pairs merged into the `base` bindings of every log entry
   * produced by this logger (e.g. `{ env: 'production', region: 'eu-west-1' }`).
   */
  context?: LogContext
  /**
   * How records are written: `'terminal'` draws a line for a person, `'json'`
   * writes pino's JSON record. When omitted, `LOG_FORMAT` decides, then
   * `pretty`, then whether the `destination` stream is a TTY. Has no effect in
   * the browser entry.
   */
  format?: LogFormat
  /**
   * `true` is `format: 'terminal'` and `false` is `format: 'json'`; read only
   * when neither `format` nor `LOG_FORMAT` is set. Has no effect in the
   * browser entry.
   *
   * @deprecated Use `format`.
   */
  pretty?: boolean
  /**
   * The process stream records are written to, `'stdout'` or `'stderr'`.
   * Defaults to `'stdout'`. Ignored by the browser entry.
   */
  destination?: LogDestination
  /**
   * The channels every record is written to, each with its own stream,
   * format and least level. A channel without a `level` takes the logger's,
   * and the logger's level becomes the least of the channels'. Passing
   * `channels` together with `destination` or `format` throws a `TypeError`;
   * with `channels`, `pretty` and `LOG_FORMAT` are not read. When omitted,
   * records go to the one channel `destination` and `format` describe.
   * Ignored by the browser entry.
   */
  channels?: readonly LogChannel[]
  /**
   * The root filter, from `@open-tomato/service`: its rules and allow list
   * act on every call's fields and message, and on every child's bindings,
   * and a scope's own filter stacks on it. Its rules, not its allow list,
   * also act on the serialized `err`, `text` included. Without it, or with
   * one holding no rule and no allow list, the logger is pino's own. Ignored
   * by the browser entry.
   */
  filter?: LogFilter
}

/**
 * Options accepted by {@link createHttpLogger} to customise the pino-http
 * middleware instance.
 */
export interface HttpLoggerOptions {
  /**
   * An existing {@link Logger} instance to use as the underlying pino logger.
   * When omitted, pino-http creates its own logger using default settings.
   */
  logger?: Logger
  /**
   * Additional field paths to redact from request/response log entries (merged
   * with the default set: `authorization`, `cookie`, and `x-api-key` headers).
   * Supports the same path syntax as pino's `redact` option.
   */
  redact?: string[]
  /**
   * URL path prefixes for which HTTP logging is skipped entirely. Merged with
   * the default ignore list: `['/_health', '/_control']`.
   */
  ignoreRoutes?: string[]
}
