# health

The MCP adapter's standalone health endpoint, a `node:http` server beside
the MCP transport in HTTP mode.

- `buildHealthResponse(serviceId, clients)` reads each client's `status`:
  any `error` makes the whole response `error`, else any `starting` or
  `degraded` makes it `degraded`, else it is `ok`. An optional third
  argument, a `ServiceIdentity`, is carried on the body as `identity`;
  without it the body has no `identity` key.
- `startHealthServer(config)` serves three routes under `config.path` and
  `404` on every other path. It resolves once the server listens, with the
  bound `port`, the `requested` port, `fellBack`, and `stop()`.

| Route | Answer |
|---|---|
| `config.path` | `buildHealthResponse` as JSON, `200` for `ok` and `degraded`, `503` for `error`; runs no check |
| `${config.path}/ready` | runs the clients' checks, then `200` when ready and `503` when not, with the core's health report as body and `Cache-Control: no-store` |
| `${config.path}/live` | `200 {"live":true}` while the process answers |

A trailing slash of `config.path` is dropped before `/ready` and `/live`
are appended, so a `config.path` of `/` serves them at `/ready` and
`/live`. An `identity` in the config is handed to `buildHealthResponse`, so
the health body carries it; `createMCP` passes the identity it resolved.

## Readiness and liveness

Readiness says whether the instance should get traffic; liveness says
whether it should be restarted. A peer that dies under a running service
can turn readiness off and leaves liveness on: traffic stops, nothing
restarts, and readiness comes back on the first poll after the peer does.

`startHealthServer` builds one runner with the core's `createHealthCheck`
before it listens, over `config.clients`, each of kind `client`. Each poll
of the ready route calls `run()`, which runs every client's `check` in
parallel, shares a run already in flight, and reuses the last result
within `config.checkCacheMs`. A check that outlasts `config.checkTimeoutMs`
has its signal aborted and counts as failed. Either option left out takes
the core runner's default, 2 000 and 5 000 ms; `createMCP` always passes
the two from the `health` config, which defaults them the same way. A
`checkTimeoutMs` not above 0 or a `checkCacheMs` below 0 makes
`startHealthServer` reject with a `TypeError` before it listens. The runner
logs through `config.logger`: `warn` `dependency check failed` with
`{ dependency }` and the error under `err` when a client starts failing,
`info` `dependency check recovered` when it passes again.

The answer is `aggregateHealth(entries, { started: true })`, the core's
rule, so the body is `{ status, ready, dependencies }`:

- a client whose check failed reads `error` in `dependencies`, while its
  own `status` is left as it was;
- `ready` counts a client only when its `required` is `true`, so a peer's
  open breaker or failing check shows as `error` in `status` and leaves
  `ready` true by default; a required one in `error` answers `503`;
- a client is never restarted, and its check runs in every status but
  `stopped`.

The status code follows `ready`, not `status`. A report that cannot be
built, such as a client whose `status` throws, is logged at `error`
(`Health readiness check error`) and answered `503`
`{"status":"error","ready":false}`.

`config.path` keeps its 2.x answer, read from the clients' own statuses
only. It never runs a check, so a monitor still reading it never sees a
check's verdict; point a monitor at the ready route and a restarter at the
live one.

## How it picks its port

The server listens through `listenOnPickedPort` (`listen.md`), so a taken
health port no longer kills the process. Without `config.strict`, a taken
port falls back to the first free one of the next 20, and
`warnOnFallback` logs a `warn` record naming the taken port, the bound one,
`health.strictPort` and `HEALTH_PORT_STRICT`. With `config.strict`, or when
the whole range is taken, the promise rejects with `PortInUseError`, which
names `config.configKey` (default `health.port`) and logs no warning.

Once the server listens it carries an `error` listener that logs at
`error`, so a later server error is reported instead of thrown as an
unhandled `error` event.

## How it is tested

`tests/health.test.ts` covers `buildHealthResponse` for each status mix,
with and without an identity (absent key without one; the given identity,
other fields unchanged, with one), then starts real servers on port `0` so no test names a fixed port. It
checks the `200`, `503` and `404` responses and the configured path, that
a served body carries the `identity` the config gives and no `identity`
key without one, that
port `0` resolves with the system's port, that a free asked port is used
with no warning, that a port held by a real `node:net` server falls back to
a later port that serves the route and logs the one warning with its
fields and message, that `strict` rejects with `PortInUseError` naming
`health.port` (or the given key) and logs nothing, and that an `error`
emitted after listening reaches `logger.error`. Removing the `onPicked`
hook fails the fallback case, and removing the `error` listener fails the
last one, so both checks can fail.

Its ready and live cases use fake clients carrying a `check` (a `vi.fn`
that rejects with a fault code while the test holds it failing) and run
with `checkCacheMs: 0` unless a case is about the cache, and each asserts
how often the check was called, so a case cannot pass without reaching
it. They check that live answers `{ live: true }` under the configured
path and runs no check; that ready answers the report with `no-store`,
`503` while a required client fails its check and `200` once it passes,
with the `warn` and `info` lines; that a client with `required` unset
reads `error` and leaves ready `200`, and that an open breaker answers
`200` unrequired and `503` required; that the health route keeps its 2.x
body and runs no check while ready reads a failure; that polls within
`checkCacheMs`, or the default window, share one run; that a hanging check
is aborted after a 20 ms `checkTimeoutMs` and answers `503` within 250 ms
more; the `/` and trailing-slash paths; `404` for other paths under the
health path; the `503` and `error` line of a report that cannot be built;
and the `TypeError` for a `checkTimeoutMs` of 0. Mutation controls each
reddened cases: building clients as kind `dependency`, dropping
`Cache-Control`, dropping the timeout, not stripping the trailing slash,
and answering the health path with the ready report.

## Usage

`createMCP` calls it in HTTP mode once the transport listens, with the
health port and strict flag from `resolvePortConfig`, the check timing from
the `health` config, and its own logger:

```ts
import { createConsoleLogger } from '@open-tomato/service';
import { startHealthServer } from '@open-tomato/service-mcp';

const logger = createConsoleLogger('my-svc');
const health = await startHealthServer({
  port: 3001, strict: false, path: '/health', serviceId: 'my-svc', clients: [], logger,
  checkTimeoutMs: 2_000, checkCacheMs: 5_000,
});
logger.info({ port: health.port }, 'health server listening'); // 3001, or a later port when 3001 was taken
// GET /health, /health/ready and /health/live now answer.
health.stop();
```
