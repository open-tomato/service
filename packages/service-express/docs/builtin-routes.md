# builtin-routes

`mountBuiltinRoutes(app, config, logger, ctx)` mounts the routes every
Express service carries: three health routes and, when `config.control` is
set, the operator control plane under `/_control`. `createService` calls it
once the dependencies have started, after the standard middleware and
before the plugins, the service's own routes and the error handler, so no
user-auth middleware a service adds reaches these routes.

| Route | Answer |
|---|---|
| `GET /health` | `200 {"status":"ok"}`, or `503 {"status":"error"}` while a dependency or client is in `error` |
| `GET /health/ready` | runs the checks, then `200` when ready and `503` when not, with the core's health report as body and `Cache-Control: no-store` |
| `GET /health/live` | `200 {"live":true}` while the process answers |

## Readiness and liveness

Readiness says whether the instance should get traffic; liveness says
whether it should be restarted. A database that dies under a running
service turns readiness off and leaves liveness on: a load balancer stops
sending traffic, nothing restarts, and readiness comes back on the first
poll after the database does.

`/health/ready` reads one runner, built with the core's `createHealthCheck`
when the routes are mounted, over `config.dependencies` (kind
`dependency`) and `config.clients` (kind `client`). Each poll calls
`run()`, which runs every entry's `check` in parallel, shares a run already
in flight, and reuses the last result within `config.health.checkCacheMs`.
A check that outlasts `config.health.checkTimeoutMs` has its signal aborted
and counts as failed. The runner logs through the service logger: `warn`
`dependency check failed` when an entry starts failing, `info` `dependency
check recovered` when it passes again.

The answer is `aggregateHealth(entries, { started: true })`, the core's
rule, so the body is `{ status, ready, dependencies }`:

- an entry whose check failed reads `error` in `dependencies`, while its
  own `status` stays `running`;
- `ready` counts a dependency unless its `required` is `false`, and a
  client only when its `required` is `true`, so a peer's open breaker
  shows as `error` in `status` and leaves `ready` true by default;
- the service reads as started, so a required dependency `stopped` or
  `stopping`, such as one stopped through the control plane, is not ready;
- a dependency in `error` has its `start()` retried by the poll, at most
  once per cache window; a client is never restarted.

The status code follows `ready`, not `status`: a dead optional peer reads
`status: "error"` and still answers `200`.

`/health` keeps its 2.x answer, read from the entries' own statuses only.
It never runs a check, so a monitor still reading it never sees a check's
verdict; point a monitor at `/health/ready` and a restarter at
`/health/live`.

Express does not build on the core's `createRuntime`, so the module reads
no runtime state. `createService`'s `stop()` closes the server before it
stops the dependencies, so no poll reaches a service whose dependencies are
stopping.

## How it is tested

`src/builtin-routes.test.ts` mounts the routes on a bare Express app with
fake dependencies and clients, whose statuses and checks the tests set by
hand, and drives them with supertest. The `/health` cases are the 2.x ones,
unchanged. The `/health/live` cases answer `{ live: true }`, also while the
service is not ready. The `/health/ready` cases cover a ready report with
`Cache-Control: no-store`; a rejecting check turning `ready` off while the
dependency's own status stays `running`; the failure and recovery logged
once each through the given logger; `/health` unmoved by a failing check; a
dependency stopped after the start; `required: false` on a dependency; a
client in `error` with `required` unset and set; a dependency's start
retried while a client's is not; checks shared within `checkCacheMs` and
rerun with it at 0; and a hanging check failed after a `checkTimeoutMs` of
20 ms with its signal aborted.

Eight mutations of the module each failed one to eight of those cases: a
runner built per request, the two kinds swapped, the `Cache-Control` header
dropped, `started: false`, the status code read from `status` instead of
`ready`, and `checkTimeoutMs`, `checkCacheMs` or the logger left unpassed.

## Usage

The module is internal to the adapter and is not exported from the package
entry. A service sets the checks' timing through `createService`'s `health`
config and gives a dependency or client its `check` and `required`:

```ts
const db = createDependency({
  name: 'db',
  onStart: async () => { await pool.connect(); },
  onStop: async () => { await pool.end(); },
  // Throws the driver's fault code only, never its message.
  check: async () => {
    try {
      await pool.query('select 1');
    } catch (err) {
      throw new Error((err as { code?: string }).code ?? 'DB_CHECK_FAILED');
    }
  },
});

await createService({
  serviceId: 'orders',
  dependencies: [db],
  health: { checkTimeoutMs: 2_000, checkCacheMs: 5_000 },
  register(app) { app.get('/orders', listOrders); },
});
```

## Integration test

`src/create-service.health.integration.test.ts` runs the health routes
through `createService`: a dependency check that fails then passes, a
required and an unrequired client with an open breaker, and a route behind
`requireAuth`, which refuses while the health routes answer without a token.
