# Changelog

## 2.2.3 — 2026-12-31, A request body that cannot be read stays out of the log
<!-- rafa:fragments fix-parse-error-body -->

- error handler: the error of a body parser is reported without the request's raw body, in the log line, `errors.onError`, `errors.format` and the error handed to a host app. A body that does not parse is logged and answered with the fixed message `The request body could not be parsed`, still 400 `BAD_REQUEST`; the parser's own message can quote the body. The reported error is still a `SyntaxError` with `type` `entity.parse.failed`, so code that tested `'body' in err` should test `type`

## 2.2.2 — 2026-12-30, An uncaught exception during a shutdown exits 1
<!-- rafa:fragments rafa-134-spec-runtime-bug-sweep-service-express -->

- service-express: an uncaught exception while a `SIGTERM` or `SIGINT` shutdown is under way makes the process exit 1 once the shutdown is done, where it used to exit 0 (#114)

## 2.2.1 — 2026-12-29, Plain http responses leave out upgrade-insecure-requests
<!-- rafa:fragments fix-csp-plain-http -->

- middleware: a response to a plain http client leaves `upgrade-insecure-requests` out of helmet's content security policy, so a web app served over http on `localhost` loads its scripts and styles in Safari and iOS WebViews instead of rendering blank; a client reached over https, directly or through a proxy whose first `X-Forwarded-Proto` value is `https`, keeps every default, and every response names `X-Forwarded-Proto` in `Vary` so a shared cache keeps the two policies apart

## 2.2.0 — 2026-12-28, Readiness and liveness routes; Crash exit code, late error logging and rate limiter start-up fixes
<!-- rafa:fragments rafa-87-spec-dependency-check-after-service-express rafa-100-spec-runtime-bug-sweep-service-express -->

- health: GET /health/ready runs the dependency and client checks and answers 503 when not ready
- health: GET /health/live answers whether the process is up
- config: a health config takes checkTimeoutMs and checkCacheMs
- shutdown: an uncaught exception logs its stack and exits 1 after the graceful shutdown, not 0 (#96)
- errors: an error raised after the response has started is logged once (#77)
- middleware: start-up no longer prints a rate limiter deprecation warning (#97)

## 2.1.1 — 2026-12-21, Require express-rate-limit 8.7.6, past a rate-limit bypass advisory
<!-- rafa:fragments dependabot-52 -->

- service-express: requires express-rate-limit ^8.7.6 (was ^8.7.3), which fixes GHSA-cppf-2hm6-mrvm, where a polluted Object.prototype could turn rate limiting off

## 2.1.0 — 2026-12-14, Service identity at start-up; Errors config, onError and escalation; Request trail for Express
<!-- rafa:fragments rafa-28-spec-service-identity-start-service-express rafa-30-spec-errors-config-onerror-service-express rafa-31-spec-request-trail-express-service-express -->

- service-express: `createService` accepts optional `version` and `identity`, resolves the identity at start-up, binds `instanceId` on every log line, exposes it on `ctx.identity` and the returned handle, and returns it from `GET /_control/status`; the package exports a ready `git` detector and its `gitRunner`.
- service-express: `createService` accepts an `errors` option. The error handler now reports through the core's `reportError`: it calls `errors.onError` with the HTTP context, logs `{ err, status, code }`, and with `throwOnError: true` passes the same error object to the next error middleware. `formatError` is now an alias of `errors.format`, which wins when both are set. A request that answers 5xx now closes with an `info` `request completed` record without `err`, so the handler's line is the only one carrying the error.
- service-express: Every request now leaves a readable trail. An entry line, `<METHOD> <path> received`, is logged at `info` the moment it arrives, with the IP, user agent, the headers kept by the new `requestLog` config (`allow`, `deny`, `prefixes`; credentials always `[redacted]`) and the query string's keys only. Route and error-handler lines carry the request's `traceId` and `entryAt`, drawn as `+Nms` in the terminal. The closing `request completed` line is slimmed to `req { method, url }`, `res { statusCode }` and `responseTime`, and malformed bodies and rate-limited (429) requests are now logged.

## 2.0.0 — 2026-11-07, Express on the shared core
<!-- rafa:fragments banner-service-once-service-express breadcrumb-hierarchy-service-express error-handler-service-express logger-type-service-express logging-output-service-express retry-and-client-names-service-express startup-ports-logging-service-express -->

- express: the `started` line carries `service` once.
- express: a route that throws is answered with the core's `{ code, message, details? }` body, built by `toErrorResponse`, in place of `{ error }`; the control routes keep `{ error }` for now
- express: `createErrorHandler(logger, format?)` writes one line per error through the service logger, a warning with the code for a 4xx and an error with the hidden name, code, reason and stack for a 5xx, and a logger that throws never costs the caller the response
- express: `config.formatError` replaces the default rule and falls back to it when it throws, and the error classes and `toErrorResponse` are re-exported
- express: creates its logger with `createLogger` from `@open-tomato/service-logger`, which it now depends on directly
- express: A crumb logged through `req.log` no longer carries `req`; the `request completed` line still carries `req`, `res` and `responseTime` under the same `traceId`. An `x-request-id` outside `[A-Za-z0-9._:-]{1,64}` is replaced by a new UUID, which the response echoes.
- express: the re-exported `createHttpClient` requires `opts.name`, as the core's does
- express: `createService` falls back to the next free port with a warning when its port is taken, rejects with `PortInUseError` under the new `strictPort` (or `PORT_STRICT`), reads `PORT` when the config omits the port, logs a `started` banner with the new `features` config, and returns the bound `port` and `url` on its handle; under `NODE_ENV=test` a port given in config or `PORT` is now honoured; request logs go through the service logger, with an `x-request-id` taken from the request or a new UUID, echoed on the response and logged as `traceId`.
- docs: the README shows the `inDomain` and `scoped` chain with a step per call
- docs: the README documents the port and strict settings with their env names, the fallback warning, the `started` banner, the handle's port and URL, and `traceId`

## 1.0.2 — 2026-10-28, README with examples on the npm page
<!-- rafa:fragments npm-readme-service-express -->

- docs: the npm page shows what the package does, worked examples and its options

## 1.0.1 — 2026-10-28, Installs: sibling ranges name the released version
<!-- rafa:fragments installable-ranges-service-express -->

- express: the published manifest requires ^1.0.0 of its @open-tomato siblings; 1.0.0 required ^0.0.0 and did not install

## 1.0.0 — 2026-10-27, First public release
<!-- rafa:fragments first-release-express -->

- express: Express 5 service with security middleware, health and control routes, graceful shutdown
