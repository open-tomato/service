import type { ResolvedServiceConfig } from './schema.js';
import type { Logger } from '@open-tomato/service';
import type { Application, NextFunction, Request, RequestHandler, Response } from 'express';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Logger as PinoLogger } from 'pino';

import { randomUUID } from 'node:crypto';

import { ENTRY_AT_FIELD, isTraceId, requestHeaderFilter, TRACE_ID_FIELD } from '@open-tomato/service';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';

/** The header a request id arrives on and the response answers with. */
export const REQUEST_ID_HEADER = 'x-request-id';

/**
 * Shapes pino-http's closing record for a failed request: the record it would
 * write, without its `err` key. The error handler's line is the one record of
 * a request that carries `err`.
 *
 * @param _req - The request, unused.
 * @param _res - The response, unused.
 * @param _err - The error pino-http saw, unused.
 * @param val - The record pino-http built: `res`, `err` and `responseTime`.
 * @returns That record without `err`.
 */
function dropClosingError(
  _req: IncomingMessage,
  _res: ServerResponse,
  _err: Error,
  val: Record<string, unknown>,
): Record<string, unknown> {
  const rest = { ...val };
  delete rest['err'];
  return rest;
}

/**
 * Picks the id of a request: its `x-request-id` header when `isTraceId` from
 * `@open-tomato/service` accepts it (`[A-Za-z0-9._:-]{1,64}`), else a new UUID.
 * The response answers with the id chosen, on `x-request-id`.
 *
 * @param req - The incoming request.
 * @param res - The response the id is echoed on.
 * @returns The request id pino-http stores as `req.id`.
 */
export function genRequestId(req: IncomingMessage, res: ServerResponse): string {
  const header = req.headers[REQUEST_ID_HEADER];
  const id = isTraceId(header)
    ? header
    : randomUUID();
  res.setHeader(REQUEST_ID_HEADER, id);
  return id;
}

/**
 * Cuts a URL at its first `?`, so a log line never carries a query value.
 *
 * @param url - A request URL, such as `/orders?token=x`.
 * @returns The URL without its query string, such as `/orders`.
 */
function withoutQuery(url: string): string {
  const mark = url.indexOf('?');
  return mark === -1
    ? url
    : url.slice(0, mark);
}

/**
 * The path a request asked for: `req.originalUrl`, else `req.url`, without
 * its query string.
 *
 * @param req - The incoming request.
 * @returns The request's path.
 */
function pathOf(req: Request): string {
  return withoutQuery(req.originalUrl ?? req.url);
}

/**
 * The keys of a request's query string, each once and in the order they first
 * appear, read with `URLSearchParams`; never a value.
 *
 * @param req - The incoming request.
 * @returns The keys, or `undefined` when the URL has no query string or it is empty.
 */
function queryKeysOf(req: Request): string[] | undefined {
  const url = req.originalUrl ?? req.url;
  const mark = url.indexOf('?');
  if (mark === -1 || mark === url.length - 1) return undefined;
  return [...new Set(new URLSearchParams(url.slice(mark + 1)).keys())];
}

/**
 * The closing record's `req`: the method and the URL without its query string.
 * pino-http hands it pino's standard serialized request, whose `url` is the
 * request's `originalUrl`.
 *
 * @param req - The serialized request.
 * @param req.method - The request's method.
 * @param req.url - The request's URL.
 * @returns `{ method, url }`.
 */
function slimRequest(req: { method?: unknown, url?: unknown }): { method: unknown, url: unknown } {
  return {
    method: req.method,
    url: typeof req.url === 'string'
      ? withoutQuery(req.url)
      : req.url,
  };
}

/**
 * The closing record's `res`: the status code alone.
 *
 * @param res - The serialized response.
 * @param res.statusCode - The response's status code.
 * @returns `{ statusCode }`.
 */
function slimResponse(res: { statusCode?: unknown }): { statusCode: unknown } {
  return { statusCode: res.statusCode };
}

/**
 * Binds `entryAt` (the core's `ENTRY_AT_FIELD`) to `Date.now()` on `req.log`,
 * so every record written through `req.log` carries the time the request
 * reached the stack, and the terminal format draws `+Nms`.
 * Mounted straight after pino-http, which has already written the entry line
 * and holds its own logger for the closing line, so neither of those carries it.
 *
 * @param req - The incoming request, whose `req.log` pino-http set.
 * @param _res - The response, unused.
 * @param next - Passes the request on.
 */
export function entryAt(req: Request, _res: Response, next: NextFunction): void {
  req.log = req.log.child({ [ENTRY_AT_FIELD]: Date.now() });
  next();
}

/**
 * Whether the client reached the service over https: directly (`req.secure`,
 * which reads `X-Forwarded-Proto` only when Express's `trust proxy` is set), or
 * through a proxy whose first `X-Forwarded-Proto` value, the one the client
 * used, is `https`. The header counts without `trust proxy` because it decides
 * one thing only, whether the response's policy carries
 * `upgrade-insecure-requests`: a forged value changes the policy of the
 * response it asks for, and {@link securityHeaders} names the header in `Vary`,
 * so a shared cache does not hand that policy to other clients.
 *
 * @param req - The incoming request.
 * @returns True when the client's connection was https.
 */
function reachedOverHttps(req: Request): boolean {
  if (req.secure) return true;
  const forwarded = req.headers['x-forwarded-proto'];
  const header = Array.isArray(forwarded)
    ? forwarded[0]
    : forwarded;
  return header?.split(',')[0]?.trim().toLowerCase() === 'https';
}

/**
 * helmet's default headers, with one change for plain http: the content
 * security policy leaves out `upgrade-insecure-requests`. That directive makes
 * the browser rewrite the page's `http` requests to `https`, and WebKit does so
 * on `localhost` too, so a page served over plain http would ask for its
 * scripts and styles at an `https` address that does not answer, and render
 * blank. A response to an https client keeps every default
 * ({@link reachedOverHttps}). Every response names `X-Forwarded-Proto` in
 * `Vary`, since its policy depends on that header.
 *
 * @returns The middleware that sets the headers.
 */
function securityHeaders(): RequestHandler {
  const overHttps = helmet();
  const overPlainHttp = helmet({
    contentSecurityPolicy: { directives: { upgradeInsecureRequests: null } },
  });
  return (req, res, next) => {
    res.vary('X-Forwarded-Proto');
    const headers = reachedOverHttps(req)
      ? overHttps
      : overPlainHttp;
    headers(req, res, next);
  };
}

/**
 * Attaches the standard middleware stack to the given Express app.
 *
 * Applied in order:
 * 1. `pino-http` — request logging through the service logger, first so that a
 *    request the later middleware refuses (a malformed body, a rate-limited
 *    caller) still has its lines. Each request gets an id from
 *    {@link genRequestId}, and pino-http's `req.log` binds only that id, as
 *    `traceId` (`quietReqLogger`), so a crumb carries no `req`. At arrival it writes the
 *    entry line, `info` `<METHOD> <path> received`, with `ip`, `ua` (the
 *    `user-agent` header, when present), `headers` through
 *    `requestHeaderFilter(config.requestLog)` (credentials kept as
 *    `'[redacted]'`) and `query`, the query string's keys only; it has no `req`.
 *    At the end it writes `request completed` with `req: { method, url }` (no
 *    query string), `res: { statusCode }` and `responseTime` under the same
 *    `traceId`, or `request aborted` when the connection closed before the
 *    response ended. A failed request (a 5xx, or an error pino-http saw) closes
 *    with the same `info` line and no `err` ({@link dropClosingError}), since
 *    the error handler writes the request's one `err` line
 * 2. {@link entryAt} — binds `entryAt` on `req.log`, straight after pino-http,
 *    so a record written through `req.log` carries it and pino-http's entry
 *    and closing lines do not
 * 3. `helmet` — sets secure HTTP headers; on plain http its content security
 *    policy leaves out `upgrade-insecure-requests` ({@link securityHeaders})
 * 4. `cors` — configures allowed origins from `config.cors`; denies all cross-origin when omitted
 * 5. `express.json` — parses JSON bodies up to `config.body.limit` (default `'1mb'`)
 * 6. `express.urlencoded` — parses URL-encoded bodies
 * 7. `cookie-parser` — parses Cookie headers
 * 8. `express-rate-limit` — limits requests per window (default 100 req / 60 s)
 *
 * @param app - The Express application to configure.
 * @param config - Resolved service configuration.
 * @param logger - The service logger. pino-http writes through it, so it must be a
 *   pino logger at runtime, as `createLogger` from service-logger returns.
 */
export function applyMiddleware(
  app: Application,
  config: ResolvedServiceConfig,
  logger: Logger,
): void {
  logger.debug({ serviceId: config.serviceId }, 'applying middleware');
  const filterHeaders = requestHeaderFilter(config.requestLog);
  app.use(pinoHttp<Request, Response>({
    logger: logger as unknown as PinoLogger,
    genReqId: genRequestId,
    quietReqLogger: true,
    customAttributeKeys: { reqId: TRACE_ID_FIELD },
    customReceivedMessage: (req) => `${req.method} ${pathOf(req)} received`,
    customReceivedObject: (req, _res, val?: Record<string, unknown>) => {
      const entry: Record<string, unknown> = { ...val, ip: req.ip };
      delete entry['req'];
      const ua = req.headers['user-agent'];
      if (ua !== undefined) entry['ua'] = ua;
      entry['headers'] = filterHeaders(req.headers);
      const query = queryKeysOf(req);
      if (query !== undefined) entry['query'] = query;
      return entry;
    },
    serializers: { req: slimRequest, res: slimResponse },
    customErrorObject: dropClosingError,
    customErrorMessage: () => 'request completed',
  }));
  app.use(entryAt);
  app.use(securityHeaders());
  app.use(cors(config.cors
    ? { origin: config.cors.origins }
    : { origin: false }));
  app.use(express.json({ limit: config.body?.limit ?? '1mb' }));
  app.use(express.urlencoded({ extended: true }));
  app.use(cookieParser());
  app.use(
    rateLimit(
      config.rateLimit ?? { max: 100, windowMs: 60_000, standardHeaders: true, legacyHeaders: false },
    ),
  );
}
