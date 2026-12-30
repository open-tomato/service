# next-hello

The recipe for a Next.js 16 app on `@open-tomato/service`. It is a hello
world: one database-backed route, one route that calls an HTTP API with
retry and a breaker, three health routes, and an API document that reads the
same as an Express service's. Every file the recipe names is in this directory,
under the path it gives.

The Next.js runtime this recipe targets is Node only. Nothing here runs on
the Edge runtime.

## What the core gives a Next.js app

The core's three primary parts, which are the same for every framework:

- **The logger.** `src/service/logger.ts` writes JSON records on a pipe and a
  drawn line at a terminal, named after the service.
- **The health checks.** `app/health/route.ts` answers the core's report, with
  the HTTP status the core maps its `status` to. `ready/` beside it runs the
  dependencies' checks and says whether to send traffic, and `live/` says the
  process answers.
- **The database.** `src/service/postgres.ts` is a dependency with a
  lifecycle: a pool opened on start, checked with `select 1`, ended on stop.

Next.js adds no runtime requirement beyond these. What it adds is a coding
convention, listed under "Conventions" below, because a route module and
`instrumentation.ts` are loaded as separate module copies, and a function can
run a route before `register()` has resolved.

The core's `Request` and `Response` are the standard ones, so the example
needs no adapter. Its runtime holder, `src/service/runtime.ts`, is the one
shared object: it lives on `globalThis` under a `Symbol.for` key, so every
module copy finds the same runtime.

## Use cases, lightest first

1. **One Next.js app calling one HTTP API, with retry and a breaker.** Use
   the core and a lazy start. The quotes client in
   `src/service/quotes-client.ts` is this case: `createHttpClient` wraps a
   plain client, each call makes up to three attempts with exponential
   backoff and jitter between them, and a breaker opens after five failed
   calls. Set `START_MODE=lazy` and nothing starts until the first request.
   An app with no database can drop `instrumentation.ts` and the Postgres
   dependency; this example keeps both, so one recipe covers every case
   below.
2. **A database pool started at boot.** Use an eager start: `register()` in
   `instrumentation.ts` awaits `ensureStarted()`, so the pool is up before
   the first request. This is the default, `START_MODE=eager`. If the
   database is down at boot, the app still comes up, unready.
3. **A self-hosted app behind a probe or a load balancer.** Point the load
   balancer or the monitor at `GET /health/ready`. It answers 503 while the
   database is down and 200 once it is back, so traffic stops and returns
   with no restart. Point whatever restarts a hung process at `GET
   /health/live`.
4. **A Next.js service beside the Express services.** The same database rules,
   log fields, envelope and API docs, so a reader of `/api/docs` cannot tell
   which framework answers. The envelope and the operations list in
   `src/api/` are the parts that make the two alike.
5. **Later: an app shipped through the stack's base image under the instance
   monitor.** The monitor is "more like a sidecar that exposes a port in the
   container". It is not meant to act as a container of the actual service,
   a wrapper of any kind, or a gateway, and it plays the supervisor's part in
   the trade. This recipe does not cover that case.

## Layout

Paths are relative to `examples/next-hello/`.

| Path | What it holds |
|---|---|
| `package.json` | the scripts and the packages; see `PICKS.md` for the picks and their versions |
| `tsconfig.json`, `next.config.ts` | the TypeScript and Next.js options; the tracing root is this directory |
| `drizzle.config.ts`, `drizzle/` | drizzle-kit's config, and its one migration, which creates `greetings` and seeds one row |
| `src/config.ts` | the env contract, extending the core's base config |
| `src/service/logger.ts` | the root logger and the breadcrumb helpers |
| `src/service/postgres.ts` | the Postgres dependency and its fault code |
| `src/service/quotes-client.ts` | the typed quotes client |
| `src/service/runtime.ts` | the `globalThis` holder, `ensureStarted()` and the identity |
| `src/db/schema.ts` | the `greetings` table |
| `src/api/` | the envelope, the contracts, the operations list and the API document |
| `instrumentation.ts` | `register()`, the eager start |
| `app/health/route.ts` | `GET /health` |
| `app/health/ready/route.ts`, `app/health/live/route.ts` | `GET /health/ready` and `GET /health/live` |
| `app/api/**/route.ts` | the API routes, one file per path |
| `scripts/migrate.ts` | `db:migrate`, applying the migrations |
| `scripts/export-openapi.ts` | `openapi:export`, writing `.docs/openapi.json` |

## Config

The env contract is in `src/config.ts`. It extends the core's base config,
so a bad or missing key throws a `ConfigError` that names the key alone, never
its value, and a connection string never reaches a log.

| Key | Meaning |
|---|---|
| `DATABASE_URL` | the Postgres connection string, a `postgres:` or `postgresql:` URL |
| `QUOTES_URL` | the base URL of the quotes API, `http:` or `https:` |
| `START_MODE` | `eager` starts the dependencies in `register()`; `lazy` starts them on the first request. Defaults to `eager` |
| `LOG_LEVEL` | read by the core's logger; the least level written, defaulting to `info` |

The config is read from env when the holder is first needed, not at import,
so `next build` can load a route without one.

The recipe adds configuration in the order a reader needs it, smallest first.

- **No config.** A lazy start with the default logger, which writes to
  stdout: `START_MODE=lazy`, and nothing else changes.
- **Eager start.** `register()` in `instrumentation.ts` awaits
  `ensureStarted()`, and it does so only under `START_MODE` other than
  `lazy`. Under any runtime but Node it does nothing.
- **Identity.** `getIdentity()` in `src/service/runtime.ts` resolves the
  service identity once with `resolveIdentity` and the `vercel` detector from
  `@open-tomato/service/detectors`. The envelope's error helper keeps the
  result for its reports.
- **`errors.onError`.** `SERVICE_ERRORS` in `src/api/envelope.ts` is the one
  place to set it. It is empty here, so every error is absorbed and answered
  with the core's default formatter. Set `onError` there to hook each error,
  which `reportError` calls once.
- **Request logging.** `requestLog.headers` names the request headers the core
  logs. It is config only: the example logs no request headers, so the option
  is not set here.

`onError`, `requestLog` and the identity detectors are in the core from
version 2.1.0. The ready route's `runtime.checkHealth()` and a dependency's
`check` need a core newer than 2.1.0. With 2.2.0 the ready route answers 200
while the retry of a failed start hangs; a newer core answers 503.

## Run it

Install, migrate, then build or serve, from `examples/next-hello/`:

```sh
bun install
bun run db:migrate
bun run build
bun run serve
```

`bun install` restores the example's own `package.json` and lockfile. The
two `@open-tomato/*` packages come from tarballs in `.packs/`, which the
repository's `scripts/pack-example.ts` writes. It also writes each
tarball's hash into this directory's `bun.lock`, because bun pins a tarball
by its hash. To refresh them, run the script from the repository root:

```sh
bun run scripts/pack-example.ts
```

It builds both packages afresh before it packs them. When a hash changed, it
prints this line, to run from the repository root too:

```sh
cache="$(mktemp -d)" && (cd examples/next-hello && BUN_INSTALL_CACHE_DIR="$cache" bun install --frozen-lockfile --force); rm -rf "$cache"
```

The cache folder is empty so that no earlier copy of a tarball can be
installed, and `--force` is there because an install without it leaves a
stale core that is already in `node_modules`.

The example's own tests run with the root's vitest:

```sh
bun run test
bun run check-types
```

The example sits outside the root workspaces, so the root gates do not run
these. The example's CI job does.

## Routes

Each API route is one file under `app/api/`, and each exported method is an
entry in `src/api/operations.ts`. Next.js loads a route on its first hit, so
no route registers itself: the API document reads the operations list.

| Method and path | Answers |
|---|---|
| `GET /health` | the core's health report, with the status code it maps to; runs no check |
| `GET /health/ready` | the same report after the dependencies' checks: 200 when `ready` is true, 503 when not |
| `GET /health/live` | 200 with `{ live: true }` while the process answers |
| `GET /api/greetings` | every row of `greetings`, by ascending id, in the envelope |
| `GET /api/quotes` | one random quote from the upstream, in the envelope |
| `GET /api/openapi.json` | the OpenAPI 3.1 document, bare |
| `GET /api/docs` | the Swagger UI page, bare |
| `GET /api/docs/{asset}` | one of the page's script and style files, bare |

A success is `{ success: true, data }`. A failure is `{ success: false,
error: { name, message } }`, and an unknown error shows only the generic name
`Error` and the core's generic message.

To write the document to `.docs/openapi.json`, run `bun run openapi:export`.

## Conventions

These are the rules the code follows. The Next.js skill carries them too.

- **Every route awaits `ensureStarted()` before it touches a dependency.** A
  cold function can run a route before `register()` resolves.
- **A route's `catch` answers through `answerError`.** It reports the error
  once with the core's `reportError`, then answers the failure envelope. Its
  message is the core's generic text for a 5xx.
- **Log only through the logger** from `src/service/logger.ts`, never
  `console`.
- **A Postgres failure is logged by its fault code alone**, a failed check
  included. `faultCode` reads the `code` along the `cause` chain. A driver's
  message can carry the connection's address, so it is never logged.
- **An error class of the app's own is told apart by its `name`.** Next.js
  loads the class once for `instrumentation.ts` and once for the routes, so
  `instanceof` in a route reads `false` for an error thrown by a client that
  `register()` created. `isQuotesUpstreamError` checks the name. Of the
  core's own classes, `instanceof` works for `CircuitOpenError` there, and
  not for `AppError` and its subclasses.
- **`src/` imports no `next` module.** Only `app/` and `instrumentation.ts`
  import `next`.
- **No `runtime = 'edge'`** in any file. The target is Node.

## Edge cases

- **`instrumentation.ts` and the routes load separate module copies.** The
  holder lives on `globalThis` under a `Symbol.for` key, so both copies share
  one runtime.
- **A cold function runs a route before `register()` resolved.** Every route
  awaits `ensureStarted()`, so the route starts what it needs.
- **A lazy service answers 200 `degraded` before its first request.** The
  health route reads the statuses the runtime holds and starts nothing, so a
  probe before the first start gets 200 with `degraded`. A failed Postgres
  start answers 503 until a later start succeeds. The ready route also
  answers 200 before the first start, so the first request gets through.
- **The database goes down after the start.** `/health` still answers 200,
  because it reads statuses and runs no check. `/health/ready` runs `select
  1`, so it answers 503 until the database is back. It reuses a finished
  check for up to five seconds, and the driver waits between reconnects, so
  the 200 can come back up to half a minute after the database does.
- **Every connection in the pool is busy.** The check waits two seconds for a
  free one, then fails, so `/health/ready` answers 503. No request's query is
  cut off.
- **The database is down at boot, with an eager start.** `register()` logs
  `eager start failed` and the app comes up: `/health/ready` answers 503 and
  `/health/live` 200. Once the database is back, the next retry turns it
  ready, with no restart. A wrong database address or password looks the
  same, so read the fault code in the log line above it. A database that
  hangs instead of refusing the connection holds every route at boot,
  `/health/live` too, until the driver stops trying to connect after 30
  seconds.
- **A start failed and nothing asks again.** No timer retries it. A poll of
  `/health/ready` does, at most once every five seconds, and so does a
  request to a route that awaits `ensureStarted()`, such as
  `/api/greetings`. A probe on `/health` alone never does, so point the load
  balancer at `/health/ready`. It answers 503 until a try succeeds, also
  while one hangs because the database never answers the connection.
- **The quotes API is down.** The app stays ready, because the core does not
  count a client towards `ready` unless it is marked `required: true`.
  `/api/quotes` answers 502, and 503 while the breaker is open, which it is
  after five failed calls in a row.
- **Vercel cuts a shutdown at 500 ms.** The Postgres stop gives its pool up
  to five seconds, and a host that cuts a shutdown sooner ends the process
  first, so the pool is closed by disconnect.
- **An escalated error prints two lines**, the stack's and Next.js's. The
  envelope's error helper rethrows it when `errors.throwOnError` escalates it.
- **A bad or missing env key throws from `register()` in either mode.** The
  config is read before the start mode is checked, so a lazy service fails
  its `ConfigError` at boot too, not on the first request. Next.js then
  answers 500 on every route until it is restarted with the env fixed.

## Deploy notes

- Target the Node runtime; the routes declare no other.
- Keep the database and the quotes API reachable from the function. The
  health routes report them; they do not repair them.
- `DATABASE_URL` and `QUOTES_URL` come from env, never a file in the repo.
  A fake connection string in a test uses `example.com` as its host, such as
  `postgres://user:pass@example.com:5432/hello`.
