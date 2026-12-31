# Changelog

## 2.3.4 — 2026-12-31, The last call wins when a start and a stop overlap
<!-- rafa:fragments fix-165-166-overlapping-starts-and-stops -->

- dependency: a `stop()` that comes while `start()` still runs now wins. The dependency stays `stopped`, what the start opens later is closed with one more `onStop`, and that `start()` rejects. It read `running` before, although it had been stopped, so a restart that overlapped a failing start left it out of the next start, and a restart by the health poll could leave a connection open after the service stopped. When a newer `start()` has followed the stop, that one answers for the status (#165)
- dependency: a `start()` that comes while `onStop` still runs waits for it, for at most 10 seconds, before it calls `onStart`. Both hooks ran at once before, so the close could end after the start and leave an open dependency reading `stopped`. A close that ends after those 10 seconds turns the dependency to `error`, so a health poll starts it again
- runtime: `stop()` after a failed start also stops a dependency whose restart is still in its `start()`. It was left out before, and ran on in a stopped service (#165)
- runtime: `ensureStarted()` begins no new start while a `stop()` waits for the one in progress; it rejects with "is stopping". A start retried at once from the rejection of the last one outlived the stop before, and the service ran on (#166)

## 2.3.3 — 2026-12-30, A dependency restarted after a failed start no longer blocks the runtime; A service stopped after a failed start stays stopped; A stop no longer waits forever on a start that hangs
<!-- rafa:fragments fix-161-restart-before-start fix-stop-cancels-start-retry fix-stop-limits-start-wait -->

- runtime: a dependency restarted with `restartDependency` while the runtime is not running counts as started, so the next `ensureStarted()`, or the readiness poll after a failed start, starts the rest and the service turns ready. Every later start failed with "Cannot start a dependency that is already running" before, and the service stayed unready with its database back (#161)
- runtime: `stop()` after a failed start now moves the runtime to `stopped`, so a later readiness poll no longer retries the start and brings the service back up. It also stops a dependency restarted with `restartDependency` since that start. The runtime stayed `idle` before, and the next poll opened its connections again. `ensureStarted()` still starts a stopped runtime
- runtime: `stop()` waits at most `stopTimeoutMs` for a dependency's `start()` that hangs, then stops what had started and reports the hanging one in `timedOut`. It waited without a limit before, so a connection that hung during the start blocked the shutdown. The `ensureStarted()` calls that waited reject, a connection that opens later is closed at once, and a new `ensureStarted()` rejects until the hanging `start()` settles

## 2.3.2 — 2026-12-30, Log filters stack across copies of the core; The core's error classes keep their names in a minified bundle
<!-- rafa:fragments fix-log-filter-across-core-copies fix-error-names-in-bundles -->

- log filter: a filter added to a logger that another copy of the core filtered runs after that logger's own rules, as in Next.js, where `instrumentation.ts` and the routes each load a copy. It ran before them, so a `scoped` or `inDomain` filter could rewrite the text a root rule redacts and leave a secret in the log. Both copies need this version or later
- errors: `AppError`, its subclasses and `CircuitOpenError` write out their class name, so `err.name` and a log line's `err.type` keep it in a minified bundle, as `next build` makes. Both were empty there. A subclass of your own keeps its name when it writes out a `static name`; the `err.name` of one left without a name is that of the class it extends

## 2.3.1 — 2026-12-30, A client no longer shows its SDK's own check and required; An open breaker answers 503 in Next.js
<!-- rafa:fragments rafa-134-spec-runtime-bug-sweep-service fix-137-open-breaker-answers-503 -->

- service: `TypedClient<T>` leaves an SDK's own `check` and `required` out, as the client does at run time, so an unguarded `client.check(signal)` no longer compiles; only a client over an SDK with its own `check` or `required` changes, `clients.get` leaves the two names out for it as well, and the SDK's own method is called on the SDK itself (#112)
- errors: `instanceof CircuitOpenError` holds for an error made by another copy of the core, so an open breaker answers 503 `SERVICE_UNAVAILABLE` in a Next.js app with an eager start, where it answered 500 (#137)
- errors: `isEscalated` and `AppError.escalated` read a mark made by another copy of the core, so `onRequestError` in a Next.js `instrumentation.ts` can tell an error a route escalated (#137)

## 2.3.0 — 2026-12-29, A peer's 4xx no longer reaches the caller
<!-- rafa:fragments fix-102-upstream-4xx-stays-inside -->

- errors: a 4xx thrown by a method of a `createHttpClient` client, a `ZodError` included, answers a generic 502 `BAD_GATEWAY`, where it answered with the peer's status and message; it is logged at `error` and `onError` sees status 502. An `AppError` keeps its status. To answer a missing item with a 404, return `undefined` from the method and throw a `NotFoundError` in the route or tool (#102)
- errors: a 4xx error marked `expose: false` keeps its status and answers with the status's generic code and message, so the 404 of a file Express cannot send no longer carries its path (#102)

## 2.2.1 — 2026-12-29, A hanging start retry no longer turns the service ready
<!-- rafa:fragments fix-111-ready-during-hanging-retry -->

- health: after a failed start, `runtime.checkHealth()` is not ready until a start succeeds, and it and `createHealthCheck` report an entry as `error` while the retry of its failed start is still running, so the ready route stays 503 when a database hangs instead of refusing the connection; a first start and a planned restart still count as ready (#111)

## 2.2.0 — 2026-12-28, Dependency and client health checks with readiness; Filtered logger level and client health check fixes
<!-- rafa:fragments rafa-87-spec-dependency-check-after-service rafa-100-spec-runtime-bug-sweep-service -->

- dependencies: a dependency or HTTP client takes an optional check(signal) and a required flag
- health: createHealthCheck runs the checks with a timeout (2000 ms) and a cache (5000 ms), logging each failure and recovery
- health: HealthReport carries ready, and runtime.checkHealth() answers the readiness report
- health: a client's health check runs only the `check` in its options, never the wrapped SDK's own `check` (#89)
- logger: a filtered logger keeps the `level` of the logger it wraps, for reading and setting (#74)

## 2.1.0 — 2026-12-14, Service identity at start-up; Scope filter rules, channels and error text; Errors config, onError and escalation; Environment resolves NODE_ENV after the detectors
<!-- rafa:fragments rafa-28-spec-service-identity-start-service rafa-29-spec-scope-filter-rules-service rafa-30-spec-errors-config-onerror-service rafa-71-spec-environment-resolves-node-service -->

- service: Add `resolveIdentity`, which resolves a frozen service identity (version, revision, deployId, instanceId, environment) from config, the `SERVICE_*` variables, opt-in detectors run concurrently and merged in list order, and a fallback; `BaseServiceConfigSchema` accepts an optional `identity`, the new `@open-tomato/service/detectors` entry ships `vercel`, `kubernetes` and `gitDetector(run)`, the start-up line and `controlStatus` carry the identity, and integer-like dependency or client keys such as `1` are now refused.
- service: Logger scopes can carry their own filter rules: `scoped` and `inDomain` take an optional `{ filter }` that hides, redacts, masks or truncates fields and message text, stacked onto children that cannot undo them, with the engine exported as `compileFilter`, `stackFilters`, `applyFilter`, `applyToMessage`, `withFilter`, `explainFilter` and `REDACTED`; `createConsoleLogger` takes a `filter` option; `ENTRY_AT_FIELD` names the `entryAt` field; `requestHeaderFilter` and `RequestLogConfigSchema`, with an optional `requestLog` in `BaseServiceConfigSchema`, keep only allowed request headers and always redact credentials; and `AppError.toString()` returns name, message and code without details.
- service: Added `reportError`, one rule every adapter uses for an error: it formats the error, calls `errors.onError` once, writes one log line, and absorbs or escalates the error as configured. `BaseServiceConfigSchema` accepts an optional `errors` option (`onError`, `format`, `throwOnError`), validated by the newly exported `ErrorsConfigSchema`. The new `isEscalated(error)` tells whether an error was escalated, and an `AppError` exposes it as its `escalated` property, which is never written to JSON.
- service: `resolveIdentity` now reads `NODE_ENV` after the identity detectors, so a detected environment such as Vercel's `VERCEL_ENV=preview` wins over `NODE_ENV=production`; `SERVICE_ENV` still overrides every detector.

## 2.0.0 — 2026-11-07, One core for every adapter
<!-- rafa:fragments banner-service-once-service breadcrumb-hierarchy-service config-schema-service control-operations-service error-body-service health-rule-service logger-type-service logging-output-service retry-and-client-names-service runtime-service startup-ports-logging-service -->

- core: `StartupBanner` no longer has a `service` field, and `logStarted` writes none, also dropping a `service` key from `extra`. Every logger of the family binds `service` on each line, and pino wrote the key a second time when the record carried it too. A caller that passed `service` removes it; the line still names the service, from the logger.
- core: `scoped(logger, scope)` now takes the entry point's scope alone and binds it as given, and the new `inDomain(logger, domain)` binds the domain above it, as in `scoped(inDomain(logger, 'Users'), 'create')`; a call's step goes in its context object and is never bound. The core exports `DOMAIN_FIELD` and `STEP_FIELD` beside `TRACE_ID_FIELD` and `SCOPE_FIELD`, `LogBreadcrumb` types the `domain` and `step` fields, and the README documents the helpers, the field constants and the case convention.
- core: adds `BaseServiceConfigSchema`, the config every adapter shares (`serviceId`, `version`, `dependencies` and `clients` as records by key, `control` and `stopTimeoutMs`), which an adapter extends with `.extend()`. A 1.x `dependencies` array is refused with a message naming the record form, and an enabled control plane needs a non-empty secret; `zod` becomes the core's one dependency
- core: adds the control operations as functions over a runtime, each answering a status and a body for any transport to send: `controlStatus`, `listDependencies`, `pauseDependency`, `resumeDependency`, `restartDependency` and `resetClient`. The status reports the `aggregateHealth` status, and the version comes from the caller
- core: `verifyControlToken(given, expected)` compares SHA-256 digests made through `crypto.subtle` in constant time, and rejects a token that is not a string and every token when the secret is empty
- core: the error classes move into the core, and `toErrorResponse` turns anything thrown into a status and one body, `{ code, message, details? }`: an `AppError` answers with its own status and body, a `ZodError` with its issues, a 4xx error with its own code, message and details, and an open circuit with 503, while a 5xx never sends the error's own message, code or details. It never throws
- core: `parseApiError` reads a failed `Response` into that body and its status, a 1.x `{ error }` body and a body that is not JSON included, and the control operations fail with the same body
- core: adds `aggregateHealth(dependencies, { started })`, which folds `{ name, status }` entries into `{ status, dependencies }` with the worst status winning: `running` is `ok`; `starting`, `degraded` and `paused` are `degraded`; `error` is `error`; `stopped` and `stopping` are `error` once the service has started and `degraded` before. `HEALTH_HTTP_STATUS` maps `ok` and `degraded` to 200 and `error` to 503, and two dependencies sharing a name keep the worse status
- core: defines its own `Logger` and `LogLevel` types and a dependency-free `createConsoleLogger`, and no longer imports pino or `@open-tomato/service-logger`, so it loads in a Next.js route or a Worker; the package declares `sideEffects: false`, and `readEnv` reads `LOG_LEVEL` through `globalThis.process`
- core: no longer exports `createServiceLogger`, `LoggerOptions` or `ServiceLogger`; create a logger with `createLogger` from `@open-tomato/service-logger`. The context logger no longer promises a `level` field
- core: adds `TRACE_ID_PATTERN` and `isTraceId`, which decide whether an incoming request id may be used as a trace id; `StartupBanner.url` is now optional, and `logStarted` leaves `url` out of the `started` record when it is not set.
- core: exports `withRetry`, `CircuitBreaker` and the `CircuitState` type, so a call that is not a client method can use the same retry policy and breaker
- core: `createHttpClient(client, opts)` requires `opts.name`, a non-empty string it uses as the client's dependency name, and throws a `TypeError` naming `opts.name` without one; every client was named `http-client` before, so health reports could not tell two apart
- core: adds `createRuntime({ serviceId, dependencies, clients, logger, stopTimeoutMs })`, which gives each named entry back under its key with its own type. `ensureStarted()` starts dependencies, then clients, once, and on a failure stops the ones already started, in reverse; `stop()` stops in reverse, gives each entry `stopTimeoutMs` (10 000 by default) and never rejects; `health()` is `aggregateHealth` over every entry. A blank `serviceId`, a bad `stopTimeoutMs` or two entries sharing a name throw a `TypeError`
- core: adds `pickPort` and `PortInUseError` (take the asked port, or fall back to the next free one of 20, with an error naming the port and the config key that sets it), `logStarted` and `StartupBanner` for a single `started` record once a service listens, and the `traceId` and `scope` breadcrumb field names.
- docs: the logger docs state the level rule for steps

## 1.0.2 — 2026-10-28, README with examples on the npm page
<!-- rafa:fragments npm-readme-service -->

- docs: the npm page shows what the package does, worked examples and its options

## 1.0.1 — 2026-10-28, Installs: sibling ranges name the released version
<!-- rafa:fragments installable-ranges-service -->

- core: the published manifest requires ^1.0.0 of its @open-tomato siblings; 1.0.0 required ^0.0.0 and did not install

## 1.0.0 — 2026-10-27, First public release
<!-- rafa:fragments first-release-service -->

- core: dependency lifecycle, typed HTTP clients, retry with backoff and a circuit breaker
