# runtime

`createRuntime` takes a service's dependencies and clients as two named
records and starts, stops and reports on them as one. It is the lifecycle
every adapter shares. Each dependency and client comes back under its key
with its own type (`runtime.deps.db`, `runtime.clients.inventory`), and
health reports and logs use each one's own `name`, which must be unique
across both records.

## Lifecycle

The runtime's `state` is `idle`, `starting`, `running`, `stopping` or
`stopped`.

- `ensureStarted()` starts the dependencies in key order, then the
  clients. Calls made while a start is in progress share it, and a call
  once running resolves at once. When one fails, those already started
  are stopped in reverse, the call rejects with that error, and the
  runtime goes back to `idle`, so the next call tries again. A call while
  `stopping` rejects.
- A dependency restarted through the control operations while the runtime
  is not running counts as started: the next `ensureStarted()` starts the
  rest around it, and stops it with the others when a later one fails. An
  entry that read `running` when the runtime was created is still started,
  since a client reads so before its first start. A `Dependency` written by
  hand must therefore not turn `running` before its `start()`, or that
  `start()` is never called.
- `stop()` stops the clients, then the dependencies, in reverse start
  order. Each `stop()` gets `stopTimeoutMs` (default 10 000). The call
  never rejects: it reports each name as stopped, failed or timed out.
  After a failed start it stops only a dependency restarted since, paused or
  not, and the runtime goes to `stopped`, so no health poll starts it again.
  Before any start it does nothing.
- A `stop()` during a start waits for it, since what the start opens has to
  be closed. When a dependency is still starting `stopTimeoutMs` after the
  call, the stop gives up on it: it stops what had started, reports that one
  as timed out, and the `ensureStarted()` calls that waited reject. If that
  `start()` succeeds later, the runtime closes it at once. Until it has
  settled and been closed, a new `ensureStarted()` rejects and starts
  nothing, since the same dependency cannot start twice. A rollback in
  progress is waited for, each of its stops with its own `stopTimeoutMs`.
- While a `stop()` waits, `ensureStarted()` joins the start in progress but
  begins no other: it rejects as it does while `stopping`. So code that
  retries at once when a start fails cannot start the service behind the
  stop. Once the stop has resolved, a call starts the runtime again.
- A `stop()` while running or after a failed start also stops a dependency
  whose own restart, by a control operation or by a health poll, is still in
  its `start()`. What that start opens later is closed (see
  `docs/dependency.md`). A control restart that is still in its `stop()` at
  that moment is not held back: its `start()` follows, and the dependency
  runs on in a stopped runtime. So refuse control calls once the shutdown
  begins.

A key that JavaScript reads as an array index, such as `"1"`, is refused,
since it would start before every other key.

## health() and checkHealth()

Both answer a `HealthReport` (see `docs/health.md`). A client counts
towards `ready` only when its `required` is `true`. A dependency counts
unless its `required` is `false`. A runtime that is `stopping` or
`stopped` is never ready, so traffic stops before the dependencies close.

`health()` is synchronous and reads each entry's own status. It runs no
check, so a check's verdict never reaches it.

`checkHealth()` is the readiness poll. It never rejects, and concurrent
calls share the one in flight. What it does depends on the state:

| State | What it does |
|---|---|
| `running` | runs every `check` through one `createHealthCheck` runner, and answers with an entry whose check failed read as `error` |
| `idle` after a failed start | retries `ensureStarted()`, at most once per cache window, then answers as below for the state it lands in |
| `idle`, never started | answers `health()`: a lazy runtime stays lazy, and is ready before its first start |
| `starting`, after a failed start | runs no check, and answers not ready, with an entry in `starting` read as `error` |
| `starting` otherwise, `stopping`, `stopped` | answers `health()` and runs no check |

The runner is built once, over the dependencies (kind `dependency`) and
the clients (kind `client`), with the runtime's logger. It shares a run
among concurrent calls, reuses its result for `checkCacheMs`, logs each
change of a failing mark, and retries the start of a dependency in
`error`, such as one whose control restart failed while its database was
down. `docs/health-check.md` has its rules.

### The start retry

After a failed start, the dependency that failed reads `error` and the
others were rolled back to `stopped`. `checkHealth()` is not ready from
then until a start succeeds, even when the one that failed has `required`
set to `false`, since none of the others is running. A passing check
never revives it: the poll calls `ensureStarted()` instead, at most once
per `checkCacheMs` from the last retry. The first poll after the failure
retries at once. When the start succeeds, the same poll runs the checks
and answers from them. When it fails, the failure is logged as any
failed start is, and the poll answers not ready.

The poll waits at most `checkTimeoutMs` for the retried start. A slower
start keeps going, and later polls see the runtime `starting` until it
settles. All of them answer not ready, and while a failed start is being
retried, by a poll or by a request that calls `ensureStarted()`, an entry
in `starting` reads `error`. Its own status stays `starting`, which is what
`health()` reads. So a database that hangs instead of refusing the
connection does not turn the service ready. A start that never settles is
never retried, so give `onStart` a connect timeout of its own. A poll whose
retry succeeds then runs the checks, so it can take up to two timeouts.

Only a runtime that failed to start is retried. One that never started, or
that was stopped, is left as it is, even when its last start failed. An
`ensureStarted()` starts a stopped one, and when that start fails, the
polls retry it again.

## Options

| Option | Default | Meaning |
|---|---|---|
| `serviceId` | required | the service's identifier; non-empty; names the default logger |
| `dependencies` | `{}` | started in key order, before the clients |
| `clients` | `{}` | started after the dependencies |
| `logger` | `createConsoleLogger(serviceId)` | where the runtime and its runner log |
| `stopTimeoutMs` | `10000` | milliseconds each `stop()` gets, and how long a stop waits for a start in progress; finite, 0 or more |
| `health.checkTimeoutMs` | `2000` | milliseconds each check, and a retried start, gets; finite, above 0 |
| `health.checkCacheMs` | `5000` | milliseconds a poll's checks are shared, and the least time between two start retries; finite, 0 or more |

`createRuntime` throws a `TypeError` for a blank `serviceId`, an option
outside its range, an integer-like key, or two entries sharing a name.

## Usage

```ts
import { createDependency, createRuntime, HEALTH_HTTP_STATUS } from '@open-tomato/service';

const runtime = createRuntime({
  serviceId: 'orders',
  dependencies: {
    db: createDependency({
      name: 'db',
      client: pool,
      onStart: () => pool.connect(),
      async check() {
        try {
          await pool.query('select 1');
        } catch (err) {
          throw new Error((err as { code?: string }).code ?? 'db check failed');
        }
      },
    }),
  },
  health: { checkTimeoutMs: 2_000, checkCacheMs: 5_000 },
});

await runtime.ensureStarted();

const report = await runtime.checkHealth(); // the ready route
console.log(report.ready
  ? 200
  : 503);
console.log(HEALTH_HTTP_STATUS[runtime.health().status]); // the /health route
```

The check throws the driver's fault code only, never its message, which
can carry the connection's address.

## Tests

`src/runtime.test.ts` covers the start and stop order, the typed records,
`ensureStarted()` sharing a start and rolling back a failed one, a
dependency restarted before a start, during it, after a failed one and
during its rollback or a stop, `stop()` with a slow and a failing dependency, a start retried or
joined while a `stop()` waits, a `stop()` during a health poll's restart, a
`stop()` that gives up on a start that hangs, with that start succeeding or
failing later, and the option checks.
For health, `health()` counts a client in `error` only when it is required,
a dependency unless `required` is `false`, and is not ready while stopping
or stopped though every entry reads `running`. `checkHealth()` runs on fake
timers: a rejecting check reads `error` while the dependency's own status
and `health()` stay `running`, with one log line each way; concurrent calls
and the cache window run each check once; a hanging check fails at
`checkTimeoutMs` with its signal aborted; clients count by `required`.
Outside `running`, a lazy runtime is ready and neither starts nor checks; a
stopping one runs no check and is not ready; a failed start is retried once
per window and starts once the dependency is back; concurrent polls share
one retry; a retry that outlasts the timeout is left running and is not
ready until it settles, whether a poll or a request began it, and when it
hangs on a later dependency than the one that failed; a failed start of an
optional dependency is not ready either; a slow first start, and one after a
stop, stay ready, though an earlier start failed; and a stopped runtime is
not restarted, also when its last start had failed, or was failing while it
stopped.
