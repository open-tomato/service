# @open-tomato/service

[![npm](https://img.shields.io/npm/v/@open-tomato/service?label=npm&color=cb3837)](https://www.npmjs.com/package/@open-tomato/service)
[![CI](https://github.com/open-tomato/service/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/open-tomato/service/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](https://github.com/open-tomato/service/blob/main/LICENSE)

The framework-free core of the [@open-tomato/service](https://github.com/open-tomato/service)
stack. It gives a TypeScript service the parts every service needs:

- **Dependencies with a lifecycle.** A database pool, a queue or a cache
  becomes a `Dependency` with `start`, `stop`, `pause` and `resume`, a
  `status` you can read, and an optional health probe.
- **Typed HTTP clients.** Wrap any client object, and every method call on it
  retries with backoff and goes through a circuit breaker, with the client's
  own types kept.
- **A runtime** that starts them in order, undoes a start that fails part
  way, stops them in reverse and reports their health, the same way under
  every adapter.

Use it through an adapter: [`@open-tomato/service-express`](https://www.npmjs.com/package/@open-tomato/service-express)
for an HTTP service, or [`@open-tomato/service-mcp`](https://www.npmjs.com/package/@open-tomato/service-mcp)
for a Model Context Protocol server. The adapters start and stop what you
hand them.

```sh
npm install @open-tomato/service
```

## A dependency

`createDependency` turns anything with a start and a stop into a managed
dependency. Pass `client` and the dependency carries it, typed.

```ts
import { createDependency } from '@open-tomato/service';

class Cache {
  private readonly store = new Map<string, string>();
  async connect(): Promise<void> { /* open the connection */ }
  async close(): Promise<void> { /* close it */ }
  async get(key: string): Promise<string | undefined> { return this.store.get(key); }
}

const cache = new Cache();

const cacheDep = createDependency({
  name: 'cache',
  client: cache,
  onStart: () => cache.connect(),
  onStop: () => cache.close(),
  healthDetail: () => ({ connected: true }),
});

await cacheDep.start();
console.log(cacheDep.status); // 'running'
await cacheDep.client.get('greeting'); // typed as Cache
await cacheDep.stop();
```

A dependency moves through `stopped → starting → running → stopping →
stopped`, can be `paused` and resumed, and lands in `error` when a hook
throws.

When a start and a stop overlap, the last call wins. After a `stop()` during a
start, the dependency ends `stopped`, that `start()` rejects, and what it still
opens is closed with one more `onStop`. A `start()` during a stop waits for it,
for at most 10 seconds.

## A typed HTTP client

`createHttpClient` wraps a client object of your own. Each method call
retries on failure and passes through a circuit breaker; after enough
consecutive failures the breaker opens and calls fail fast with
`CircuitOpenError` until a probe succeeds.

```ts
import { CircuitOpenError, createHttpClient } from '@open-tomato/service';

class InventoryApi {
  async stock(sku: string): Promise<number> {
    const res = await fetch(`http://inventory:3000/stock/${sku}`);
    if (!res.ok) throw new Error(`inventory answered ${res.status}`);
    const body = await res.json() as { count: number };
    return body.count;
  }
}

const inventory = createHttpClient(new InventoryApi(), {
  name: 'inventory',
  retry: { attempts: 3, backoff: 'exponential', jitter: true },
  circuitBreaker: { threshold: 5, timeout: 30_000 },
});

await inventory.start();
try {
  const count = await inventory.stock('sku-42');
  console.log(count);
} catch (error) {
  if (error instanceof CircuitOpenError) {
    // inventory keeps failing: answer from a fallback instead of waiting
  }
}
```

| Option | Default | Meaning |
|---|---|---|
| `name` | required | the client's name, shown in health reports and logs; non-empty |
| `retry.attempts` | `3` | calls in total, the first one included |
| `retry.backoff` | `'exponential'` | `'exponential'` doubles the wait, `'linear'` keeps it constant |
| `retry.jitter` | `false` | adds a random part to each wait |
| `circuitBreaker.threshold` | `5` | consecutive failures that open the breaker |
| `circuitBreaker.timeout` | `30000` | milliseconds before an open breaker lets a probe through |

When one of the client's methods throws an error with a 4xx status, the
adapters answer their own caller with a generic 502, because the caller did
nothing wrong. To answer a missing item with a 404, return `undefined` from
the method and throw a `NotFoundError` in the route: a throw inside the
method is retried and counts towards opening the breaker. Only the object's
own methods are wrapped, so `sdk.orders.find()` on a nested object gets no
retry, no breaker and no 502.

Next.js can load the core twice, once for `instrumentation.ts` and once for
the routes. `instanceof CircuitOpenError` holds between the two, so a route
can catch the error of a client that `register()` created. For an `AppError`
class or an error class of your own, `instanceof` reads `false` there: set a
`name` in your own class and check that.

## A runtime

`createRuntime` takes a service's dependencies and clients as named
records and starts and stops them as one. Each comes back under its key,
with its own type.

```ts
import { createDependency, createHttpClient, createRuntime } from '@open-tomato/service';

class InventoryApi {
  async stock(sku: string): Promise<number> { return sku.length; }
}

const runtime = createRuntime({
  serviceId: 'orders',
  dependencies: {
    cache: createDependency({ name: 'cache', client: new Map<string, string>() }),
  },
  clients: {
    inventory: createHttpClient(new InventoryApi(), { name: 'inventory' }),
  },
});

await runtime.ensureStarted();
runtime.deps.cache.client.set('greeting', 'hello'); // typed as Map<string, string>
await runtime.clients.inventory.stock('sku-42');
console.log(runtime.health()); // { status: 'ok', ready: true, dependencies: { cache: 'running', inventory: 'running' } }

console.log(await runtime.stop()); // { stopped: ['inventory', 'cache'], failed: [], timedOut: [] }
```

- **Order.** Dependencies start in key order, then clients; `stop()`
  stops them in reverse. An integer-like key (`1`, `"0"`) is refused with
  a `TypeError`, since JavaScript would start it before every other key.
- **One start.** `ensureStarted()` starts once: calls made during a start
  share it, and a call once running resolves at once. If a dependency
  fails, the ones already started are stopped in reverse, the call rejects
  with that error, and the next call tries again. A dependency you restarted
  in between with `restartDependency` counts as started.
- **A stop that always finishes.** `stop()` never rejects. Each
  dependency gets `stopTimeoutMs` (10 000 by default); one that fails or
  outlasts it is reported, and the rest still stop. It waits as long for a
  start in progress: one that hangs is reported too, and closed if it opens
  later. No new start begins while it waits. After a failed start, it also
  keeps the ready poll from starting the service again.
- **Names.** Health reports and logs use each dependency's own `name`,
  which must be unique across dependencies and clients; `createRuntime`
  throws a `TypeError` otherwise.

## Health

A service answers two questions. Readiness asks whether it should take
traffic; liveness asks whether it should be restarted. Take a database that
dies under a running service: the monitor should flag it, traffic stops, and
nothing restarts. Readiness is "stop sending me traffic"; liveness is
"restart me".

Nothing runs a check until a dependency or client carries one. Without a
`check`, health answers as it did before checks existed.

### The report

`aggregateHealth` folds the statuses of a service's dependencies and clients
into one report: the overall `status`, whether the service is `ready` for
traffic, and each entry's own status by name. `HEALTH_HTTP_STATUS` maps the
overall status to 200 or 503.

```ts
import { aggregateHealth, HEALTH_HTTP_STATUS } from '@open-tomato/service';

const report = aggregateHealth([
  { name: 'db', status: 'running' },
  { name: 'inventory', status: 'degraded' },
], { started: true });
// { status: 'degraded', ready: true, dependencies: { db: 'running', inventory: 'degraded' } }

console.log(HEALTH_HTTP_STATUS[report.status]); // 200
```

The overall status is the worst one any entry gives, required or not, so a
dead peer still shows. Before the start, a stopped entry counts as degraded,
so a lazy service still answers 200 to the request that starts it.

| Entry status | Before start | After start |
|---|---|---|
| `running` | `ok` (200) | `ok` (200) |
| `starting`, `degraded`, `paused` | `degraded` (200) | `degraded` (200) |
| `stopped`, `stopping` | `degraded` (200) | `error` (503) |
| `error` | `error` (503) | `error` (503) |

`ready` is false when a required entry reads `error`, or reads `stopped` or
`stopping` after the start, and whenever the runtime is stopping or stopped.
`paused`,
`degraded` and `starting` keep it ready: a pause is an operator's act, and a
half-open breaker reads `degraded`. An entry with no `required` counts, so
plain `{ name, status }` entries keep their behaviour.

### A check on a dependency

A dependency's `check(signal)` resolves when the dependency works and rejects
when it does not. The runner holds the verdict, never the dependency: a
running dependency whose check rejects still reads `running` in
`runtime.health()`, and reads `error` only in the report that
`runtime.checkHealth()` answers. Its `status` changes only through its
lifecycle.

```ts
import { createDependency } from '@open-tomato/service';

export const db = createDependency({
  name: 'postgres',
  client: pool, // a pg Pool
  onStart: () => pool.connect(),
  onStop: () => pool.end(),
  async check(signal) {
    try {
      await pool.query('select 1', { signal });
    } catch (err) {
      const code = (err as { code?: unknown }).code;
      throw new Error(typeof code === 'string'
        ? code
        : 'DB_CHECK_FAILED');
    }
  },
});
```

The signal aborts when the check outlasts its timeout, so a check that honours
it gives back what it holds, such as a pool connection. Throw the driver's
fault code only, never its message: a message can carry the connection's
address, and the runner logs the error. Each change of the verdict writes one
line: `warn` "dependency check failed" with `{ dependency }` and the error
under `err`, then `info` "dependency check recovered".

### Clients and `required`

`createHttpClient` takes the same two options. A client's check calls the
peer's ready route:

```ts
import { createHttpClient } from '@open-tomato/service';

export const auth = createHttpClient(authApi, {
  name: 'auth',
  required: true,
  async check(signal) {
    const res = await fetch('https://auth.example.com/health/ready', { signal });
    if (!res.ok) throw new Error('AUTH_NOT_READY');
  },
});
```

Only the `check` in the options runs: a `check` method on the wrapped client
is never called by a health run, unless the given `check` calls it.

`required` says whether an entry counts towards `ready`. Unset, a dependency
counts and a client does not, so a peer that is down does not drain every
caller. Mark a peer `required: true` only when the service cannot serve
without it: its outage then drains the service, and its return fills it
again. A failing client reads `error` in the ready report whatever its
breaker says.

Do not make two services require each other. Each then checks the other's
ready route, so one outage turns both off, and neither comes back, since each
waits for the other. Break the cycle by leaving one side unrequired.

### Readiness: `runtime.checkHealth()`

```ts
import { createRuntime } from '@open-tomato/service';

const runtime = createRuntime({
  serviceId: 'orders',
  dependencies: { db },
  clients: { auth },
});

const ready = await runtime.checkHealth(); // the ready route: runs the checks
console.log(ready.ready); // false while the database is down
console.log(runtime.health().status); // the /health route: runs none
```

`checkHealth()` runs every check in parallel, each against its timeout. Calls
that arrive while a run is in flight share it, and a finished run is reused for
`checkCacheMs`, so a monitor and a load balancer polling together cost at most
one check per entry per window. It never rejects. The runner checks a
dependency only while it is `running`, and a client in every breaker state but
`stopped`.

While the runtime is `idle` after a failed start, the poll first retries the
start, at most once per window, and the runtime is not ready until a start
succeeds. Outside `running` it runs no check: a lazy runtime is ready before
its first start, and a stopping one is not ready.

The adapters serve the answers:

- `GET /health/ready` runs the checks: 200 when ready, 503 when not, with the
  report as its body and `Cache-Control: no-store`.
- `GET /health/live` answers 200 with `{ live: true }` while the process
  answers. Liveness is not in the report.
- `GET /health` answers over each entry's own status, so a check's verdict
  never reaches it. Point a monitor at `/health/ready` instead.

### Use cases

- One service with one database: a `check` on the database, and the monitor
  polls `/health/ready`.
- A service whose auth peer is essential: `required: true` and a `check` on
  that client, so the peer's outage drains the service and its return fills
  it again.
- A lazy Next app on serverless: no poller, so no check runs; the ready route
  is there for when one polls.
- Many instances behind a load balancer: readiness stops traffic to the
  instance whose database link broke, liveness keeps it running, and it comes
  back on the next poll after the database does.

### Edge cases

- A lazy service is ready before its first request, so that request can start
  it.
- A dependency whose start failed stays `error` until a start succeeds. A
  passing check does not revive it: the ready poll retries the start instead,
  at most once per cache window.
- A start the poll retried that hangs, as one to a database that drops
  packets does, reads `error` in the ready report until it settles. It is not
  retried meanwhile, so give `onStart` a connect timeout. An operator's restart
  through the control routes reads `starting` instead, and stays ready.
- A check that hangs counts as failed after `checkTimeoutMs`.
- A dead peer that is not required shows `error` in `status` while `ready`
  stays true.

### Configuration

Smallest first:

1. No check: health answers as it does today.
2. A `check` on the database, as above.
3. `required: true` and a `check` on an essential client, as above.
4. Tuning for a slow database or many pollers:

```ts
createRuntime({
  serviceId: 'orders',
  dependencies: { db },
  health: { checkTimeoutMs: 5_000, checkCacheMs: 10_000 },
});
```

`checkTimeoutMs` defaults to 2 000 and must be above 0; `checkCacheMs` defaults
to 5 000 and must be 0 or more. Express and MCP take the same `health` option.

## Control

The control operations are plain functions over a runtime. Each returns a
`{ status, body }` pair, so an adapter only maps it onto its transport.

```ts
import { controlStatus, createRuntime, verifyControlToken } from '@open-tomato/service';

const secret = 'configured-secret';
const sent = 'configured-secret'; // the x-control-token header, in an adapter
const runtime = createRuntime({ serviceId: 'orders' });
const startedAt = Date.now();
await runtime.ensureStarted();

if (await verifyControlToken(sent, secret)) {
  const { status, body } = controlStatus(runtime, { version: '2.0.0', startedAt });
  console.log(status, body.status); // 200 'ok'
}
```

- `controlStatus(runtime, { version, startedAt, identity? })`: the overall
  health, uptime, version, and each dependency and client. Always 200. With
  a `ServiceIdentity` from `resolveIdentity`, the body carries it as
  `identity` and takes `version` from it; the other fields are unchanged.
- `listDependencies(runtime)`: each dependency's name, status and health
  detail.
- `pauseDependency`, `resumeDependency`, `restartDependency` and
  `resetClient`, each `(runtime, name)`: 200 `{ ok: true }`, 400
  `BAD_REQUEST` for an empty name or a missing `pause`/`resume`, 404
  `NOT_FOUND` for an unknown name, and 500 `INTERNAL_ERROR` with the
  dependency's message when it throws. Each failure body is an error body,
  as in [Errors](#errors).
- `verifyControlToken(given, expected)`: compares a token in constant
  time through WebCrypto. A non-string token or an empty secret is
  rejected.

## Config

`BaseServiceConfigSchema` is the config every adapter shares, written with
[zod](https://zod.dev). An adapter, or a service, adds its own fields with
`.extend()`, so the shared fields are checked the same way everywhere.

```ts
import { z } from 'zod';

import { BaseServiceConfigSchema, createDependency } from '@open-tomato/service';

const ServiceConfigSchema = BaseServiceConfigSchema.extend({
  port: z.number().default(3000),
});

const config = ServiceConfigSchema.parse({
  serviceId: 'orders',
  dependencies: { cache: createDependency({ name: 'cache' }) },
});
console.log(config.port, config.version); // 3000 'unknown'
```

| Field | Default | Meaning |
|---|---|---|
| `serviceId` | required | the service's name; non-blank |
| `version` | `'unknown'` | the version `controlStatus` reports |
| `dependencies`, `clients` | `{}` | records of `Dependency` objects by key, as `createRuntime` takes them; a 1.x array is rejected |
| `control` | none | `{ enabled, secret }`; the secret must be non-empty while `enabled` is true |
| `stopTimeoutMs` | none, so `createRuntime` uses 10 000 | milliseconds each dependency gets to stop, and how long a stop waits for a start in progress; 0 or more |
| `identity` | none | an `IdentityConfig` for `resolveIdentity`: `version`, `revision`, `deployId`, `instanceId` and `environment` set by hand, and `detectors`, which must be functions |
| `requestLog` | none, so the default allow list applies: `user-agent`, `content-type`, `content-length`, `accept` | a `RequestLogConfig` for `requestHeaderFilter`: `headers.allow` replaces the default list, `headers.deny` drops a name and wins over both other lists, `headers.prefixes` keeps any header whose name starts with one; header names lowercased at parse; `authorization`, `cookie`, `set-cookie`, `x-api-key` and `proxy-authorization` are always kept as `'[redacted]'` |
| `errors` | none, so every error is absorbed with the default body | an `ErrorsConfigSchema` for `reportError`: `onError` and `format` must be functions, `throwOnError` a boolean; see [Reporting errors](#reporting-errors) |

zod is the core's one dependency. It has no Node-only code, so the core
still runs on the web-standard globals alone.

## Identity

A service's identity says which code it runs and which process it is.
`resolveIdentity` works it out once, at start-up, and the stack reads the
answer from there: the start-up line, the control status, the MCP health
body, the adapters' context and handle, and `instanceId` on every log line.

The start-up line is the key to the log. It ties the instance id on every
line to the version, the commit and the deploy, so a line in a log leads
back to the code and the deploy that wrote it.

Most services need no identity config at all. Move up only as far as you
need:

- **One developer, running locally.** No config. Each restart shows a new
  instance id. Add the `git` detector and the start-up line shows the
  commit, with `-dirty` while tracked files have uncommitted changes.
- **A team in staging and production.** The pipeline sets `SERVICE_REVISION`
  and `DEPLOY_ID` in one line, and the start-up line shows both.
- **A platform such as Vercel or Kubernetes.** List the platform's detector,
  and its variables fill the fields.

```ts
import { vercel } from '@open-tomato/service/detectors';

// 1. No identity config: version from `version`, else 'unknown'; a random
//    instanceId on every start.
export const plain = { serviceId: 'orders' };

// 2. The pipeline sets SERVICE_REVISION and DEPLOY_ID. Nothing in the config.

// 3. The deploy sets INSTANCE_ID to a readable name. Nothing in the config.

// 4. A platform detector, then a custom one beside it.
export const hosted = {
  serviceId: 'orders',
  identity: {
    detectors: [
      vercel,
      async (env) => ({ deployId: env('DEPLOY_TAG') }),
    ],
  },
};

// 5. Set by hand: wins over everything else.
export const pinned = { serviceId: 'orders', identity: { revision: '9f1c2ab' } };
```

Per field, the first answer wins:

| Field | Order | When nothing answers |
|---|---|---|
| `version` | `identity.version`, `SERVICE_VERSION`, the detectors | the `version` config, else `unknown` |
| `revision` | `identity.revision`, `SERVICE_REVISION`, the detectors | left out |
| `deployId` | `identity.deployId`, `DEPLOY_ID`, the detectors | left out |
| `instanceId` | `identity.instanceId`, `INSTANCE_ID`, the detectors | a random UUID, new on every start |
| `environment` | `identity.environment`, `SERVICE_ENV`, the detectors, `NODE_ENV` | left out |

- **Blank is no answer.** A value that is empty after trimming passes to
  the next source, and an answer is kept trimmed.
- **`SERVICE_ENV` answers before the detectors, `NODE_ENV` after them.**
  So a `VERCEL_ENV` of `preview` wins over `NODE_ENV=production`, and
  `SERVICE_ENV` still beats every detector.
- **Express** reads its `package.json` version when the config has no
  `version`.
- **Detectors run together**, each with two seconds. One that throws,
  rejects or runs out of time is skipped with one `warn` line naming it, and
  start-up goes on.
- **The same commit, restarted** keeps its `revision` and gets a new
  `instanceId`.
- **A dirty tree** shows `-dirty`; an untracked file alone does not count.

The detectors are on the `@open-tomato/service/detectors` subpath, apart
from the main entry, so a service that uses none of them pulls none in.

## Errors

Every error response in the stack has one body: a machine-readable `code`,
a `message`, and `details` when the error has some.

```json
{ "code": "NOT_FOUND", "message": "order not found", "details": { "orderId": "o-1" } }
```

Throw one of the error classes and the adapter answers with its status and
body. `toErrorResponse` is the rule the adapters apply to anything thrown,
and it uses what the error carries before falling back:

```ts
import { NotFoundError, toErrorResponse } from '@open-tomato/service';

console.log(toErrorResponse(new NotFoundError('order not found', { orderId: 'o-1' })));
// { status: 404, body: { code: 'NOT_FOUND', message: 'order not found', details: { orderId: 'o-1' } } }

console.log(toErrorResponse(new Error('db at db-primary.internal refused')));
// { status: 500, body: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred' } }
```

| Thrown | Status | Body |
|---|---|---|
| an `AppError` | its `statusCode` | its `toJSON()` |
| a `ZodError` | 422 | `VALIDATION_ERROR`, one field error per issue in `details` |
| a `CircuitOpenError` | 503 | `SERVICE_UNAVAILABLE` |
| an error with a 4xx `status` or `statusCode` | that status | its own `code`, `message` and `details`, or the status's code and message where it has none |
| the same, marked `expose: false` | that status | the status's code and message |
| any error above that answers a 4xx, except an `AppError`, thrown by a call of a `createHttpClient` client | 502 | `BAD_GATEWAY`, a generic message |
| an error with a 5xx status | that status | the status's generic code and message |
| anything else | 500 | `INTERNAL_ERROR`, a generic message |

A server error never sends the error's own message, code or details, which
can carry internal context, so the handler logs the error for those. To
change what callers see, set `errors.format` in the config: a function from
the thrown value to `{ status, body }`, the `ErrorFormatter` type.

On the calling side, `parseApiError(response)` reads a failed `Response`
into `{ code, message, details?, statusCode }`. It also reads a 1.x
`{ error }` body, and a body that is not JSON, by taking the code from the
status. What it returns describes the peer's answer, so throw it from a
client's method and not from a route: a peer's 4xx answers 502 from the
first, and with the peer's own status and message from the second.

| Class | Status | Code |
|---|---|---|
| `BadRequestError` | 400 | `BAD_REQUEST` |
| `UnauthorizedError` | 401 | `UNAUTHORIZED` |
| `ForbiddenError` | 403 | `FORBIDDEN` |
| `NotFoundError` | 404 | `NOT_FOUND` |
| `ConflictError` | 409 | `CONFLICT` |
| `ValidationError` | 422 | `VALIDATION_ERROR` |
| `InternalError` | 500 | `INTERNAL_ERROR`; its details are dropped when `NODE_ENV` is `production` |
| `AppError` | any | any, for a code of your own |

Each class writes out its own name, so `err.name` and the `err.type` of a log
line keep it in a minified bundle, as `next build` makes. A bundler shortens
or drops the name of a class of your own, so write that out too:

```ts
import { AppError } from '@open-tomato/service';

class QuotaError extends AppError {
  static override readonly name: string = 'QuotaError';
}

throw new QuotaError({ message: 'quota used up', statusCode: 429, code: 'QUOTA_EXCEEDED' });
```

TypeScript refuses a static `name` when it compiles for a target below ES2022.
Write `override readonly name = 'QuotaError'` there, which keeps `err.name`
and not `err.type`.

### Reporting errors

The `errors` config says what a service does with an error it answers. Every
part is optional. With no `errors` config, the client gets the default body
and one line is written per error.

- **One developer, running locally.** No config. Errors are absorbed, the
  client gets the default body, and one line is written per error.
- **A team in staging and production.** `onError` sends only server errors
  to the tracker, tagged with the trace id and the identity's revision as the
  release.
- **Many services of one group sharing a half-built server package.** Each
  sets `throwOnError: true`. The wrapping code reports what the team wants,
  reads `isEscalated` (or `escalated` on an `AppError`), and writes no second
  line of its own.

The config, smallest first:

```ts
import { toErrorResponse } from '@open-tomato/service';

const tracker = {
  capture(error: unknown, tags: Record<string, string>): void {
    console.error('tracker', tags, error);
  },
};

// 1. No config: absorbed errors and the default body.
export const plain = { serviceId: 'orders' };

// 2. Only server errors reach the tracker, tagged with the trace id and the release.
export const tracked = {
  serviceId: 'orders',
  errors: {
    onError: (error: unknown, ctx: { status: number; traceId?: string; identity?: { revision: string } }) => {
      if (ctx.status < 500) return;
      tracker.capture(error, {
        traceId: ctx.traceId ?? 'none',
        release: ctx.identity?.revision ?? 'unknown',
      });
    },
  },
};

// 3. The team's own body: `errors.format` replaces the default one.
export const formatted = {
  serviceId: 'orders',
  errors: {
    format: (error: unknown) => {
      const response = toErrorResponse(error);
      if (response.status < 500) return response;
      return { status: 500, body: { code: 'OOPS', message: 'Try again later.' } };
    },
  },
};

// 4. A wrapping package: the error is rethrown unchanged, marked as escalated.
export const wrapped = { serviceId: 'orders', errors: { throwOnError: true } };
```

- **`onError` is called once per error**, after the error is formatted. A
  promise it returns is not awaited, so a slow tracker never slows a
  response. A throw or a rejection writes one `onError failed` line, and the
  client still gets its answer.
- **One line per error.** An absorbed 5xx is written at `error`, with the
  body's message and the error under `err`. An absorbed 4xx is written at
  `warn`. An escalated error is written at `warn`, with the message
  `escalating as configured`.
- **Escalated means rethrown unchanged.** The wrapping code gets back the
  error the route threw, the same object. `isEscalated` reads `true` for an
  object. A library's `TypeError` has no `escalated` field in its JSON, so
  read `isEscalated` for it.
- **A thrown string** escalates unmarked: `isEscalated` reads `false` for it,
  since a string cannot be marked.
- **A failing `onError`** adds a line. The error gets its one line, and the
  hook's failure gets its own `onError failed` line, because they are two
  faults.

## Logging

The core writes through a `Logger`: the part of pino's API the stack uses.
A pino logger fits it, and so does one from
[`@open-tomato/service-logger`](https://www.npmjs.com/package/@open-tomato/service-logger),
which is what the adapters create. For code that runs without an
adapter, `createConsoleLogger` needs no dependency and runs anywhere a
`console` exists.

```ts
import { createConsoleLogger } from '@open-tomato/service';

const logger = createConsoleLogger('orders', { level: 'debug' });

logger.info({ orderId: 'o-1' }, 'order created');
// console.info('order created', { level: 'info', service: 'orders', orderId: 'o-1' })

logger.child({ requestId: 'r-9' }).warn('slow upstream');
```

The level comes from `options.level`, then `LOG_LEVEL`, then `info`. An
`Error` passed as the first argument lands under `err`, so its message and
stack survive.

### Breadcrumbs

A record can say where it was written. `inDomain` binds the domain once,
when a domain's logger is made; `scoped` binds the scope at the entry point
of a file's workflow; each call passes its step in the context object.
The record then names the exact place a step was called from.

```ts
import { createConsoleLogger, inDomain, scoped } from '@open-tomato/service';

const users = inDomain(createConsoleLogger('users'), 'Users');

function create(userId: string): void {
  const log = scoped(users, 'create');
  log.debug({ step: 'validate', userId }, 'checking the user');
  log.info({ step: 'insert', userId }, 'user created');
  // carries domain: 'Users', scope: 'create', step: 'insert'
}

create('42');
```

- **Case.** The domain is PascalCase, such as `Users`; the scope and the
  step are camelCase, such as `create` and `insert`.
- **The step is never bound.** It goes in the call's context object. A step
  bound on a child would stick to every record that logger writes after it.
- **Levels.** `trace` and `debug` suit the routine steps of a flow, so most
  steps get one of those; `info` marks only the key steps on the use case's
  critical path; `warn` and `error` mark a step that failed.
- **Why not `<Module>:<action>`.** Keeping the scope as one `Module:action`
  string and adding a step would bind two levels at one moment, while the
  domain is known earlier than the entry point.

The field names are constants, `DOMAIN_FIELD`, `SCOPE_FIELD`, `STEP_FIELD`
and `TRACE_ID_FIELD`, and `LogBreadcrumb` types the four fields a record may
carry. Read a record's fields through them, never as string literals.

### Filter rules

A scope can hide, mask or shorten what its records carry. Pass a `filter`
to `scoped` or `inDomain`, or to `createConsoleLogger`: its rules apply to
the scope's records and to every child the scope makes.

```ts
import { createConsoleLogger, scoped } from '@open-tomato/service';

const log = scoped(createConsoleLogger('billing'), 'charge', {
  filter: { rules: [{ path: 'card.number', action: { mask: 4 } }] },
});
log.info({ card: { number: '4111111111111111' } }, 'charged');
// carries scope: 'charge', card: { number: '…1111' }
```

A rule is one of two shapes:

- **A path** names keys separated by dots, so `headers.authorization` names
  the key inside `headers`. `*` stands for exactly one key, array indices
  included, so `items.*.token` reaches every element's `token`.
- **A pattern** is a `RegExp` with an action, such as
  `{ pattern: /Bearer \S+/, action: 'redact' }`. It acts on the matched text
  inside every string value and in the message.

The action is one of these:

- `'remove'` deletes the key, or the matched text.
- `'redact'` writes `'[redacted]'` in its place.
- `{ mask: N }` keeps the last N characters after `'…'`: `tok_1234abcd`
  becomes `…abcd`. A string of N characters or fewer is redacted, so a mask
  never shows a whole value.
- `{ truncate: N }` keeps the first N characters before `'…'`.

A test can match a masked value by its last characters: a `mask: 4` card
number still ends in `1111`, so a support person can find the charge.

**A child cannot undo its parent's rules.** A child's rules run after its
parent's, and its allow list can only narrow the parent's. A child that
allows a key its parent hid still writes the key hidden:

```ts
import { createConsoleLogger, scoped } from '@open-tomato/service';

const charge = scoped(createConsoleLogger('payments'), 'charge', {
  filter: { rules: [{ path: 'headers.authorization', action: 'redact' }] },
});
const retry = scoped(charge, 'retry', { filter: { allow: ['headers'] } });
retry.info({ headers: { authorization: 'Bearer abc' } }, 'retrying');
// headers.authorization is still '[redacted]'
```

`allow` drops every top-level field it does not list. `traceId`, `domain`,
`scope`, `step`, `instanceId`, `entryAt` and `err` are never dropped, and
`traceId` is never changed by a rule.

A malformed rule is refused with a `TypeError` that names its index, when
the scope is made. To find a path that matches nothing, which hides nothing
and looks safe, run `explainFilter` over a sample record: it reports each
rule by index and whether it matched.

A live `Error` passes through a console logger unchanged, so no rule reaches
`err` there. On `service-logger`, only the root filter reaches `err`.

## Exports

| Export | What it is |
|---|---|
| `createDependency(opts)` | a `Dependency`, or a `TypedDependency<T>` when `opts.client` is given |
| `createHttpClient(client, opts)` | the client with retry and a circuit breaker, plus the `Dependency` lifecycle; `opts.name` is required |
| `withRetry(fn, config?)` | runs `fn` with the same retry policy, for a call that is not a client method |
| `CircuitBreaker`, `CircuitState` | the breaker a client uses, for wrapping any async call; its state is `'closed'`, `'open'` or `'half-open'` |
| `CircuitOpenError` | thrown by a breaker's call while it is open |
| `createRuntime(options)` | the runtime that starts, stops and reports on a service's dependencies and clients |
| `Runtime`, `RuntimeOptions`, `RuntimeHealthOptions`, `RuntimeState`, `StopResult`, `DependencyRecord` | the runtime's types |
| `controlStatus`, `listDependencies`, `pauseDependency`, `resumeDependency`, `restartDependency`, `resetClient` | the control operations, each returning `{ status, body }` |
| `verifyControlToken(given, expected)` | the control token check, constant time, on WebCrypto |
| `ControlResult`, `ControlActionBody`, `ControlStatusBody`, `ControlStatusOptions`, `ControlTarget`, `DependencyControlStatus`, `ClientControlStatus` | the control operations' types |
| `aggregateHealth(dependencies, options)`, `HEALTH_HTTP_STATUS` | the one health rule, and its HTTP status per overall status |
| `HealthReport`, `HealthStatus`, `AggregateHealthOptions`, `HealthEntry` | the health report's types, and what it reads of each entry |
| `createHealthCheck(entries, options?)` | the health runner: runs each entry's `check` against a timeout, shares and caches its runs, marks failing entries, and retries a failed dependency's start |
| `HealthCheck`, `HealthCheckEntry`, `HealthCheckKind`, `HealthCheckOptions` | the runner's types |
| `resolveIdentity(options)` | the service's identity, resolved once at start-up and frozen |
| `ServiceIdentity`, `IdentityFields`, `IdentityConfig`, `IdentityDetector`, `ResolveIdentityOptions` | the identity's types |
| `vercel`, `kubernetes`, `gitDetector(run)` | the identity detectors, on the `@open-tomato/service/detectors` subpath, not the main entry |
| `AppError`, `BadRequestError`, `UnauthorizedError`, `ForbiddenError`, `NotFoundError`, `ConflictError`, `ValidationError`, `InternalError` | the error classes, each with its status and code |
| `toErrorResponse(error)`, `zodToValidationError(err)` | the default rule from anything thrown to `{ status, body }`, and a `ZodError` as a `ValidationError` |
| `isErrorBody(value)`, `parseApiError(response)` | the calling side: whether a value is an error body, and a failed `Response` read into one |
| `isEscalated(error)` | whether an error was escalated, rethrown unchanged under `errors.throwOnError`; an `AppError` also reads it as `escalated` |
| `reportError(error, options)` | the one reporting rule for an error a transport answers: formats it, calls `errors.onError` once, writes its one log line, and returns it absorbed or escalated; it never throws |
| `ErrorsConfig`, `ErrorContext`, `ReportOutcome` | the `errors` option, what `onError` is told, and what `reportError` decided |
| `ErrorBody`, `FieldError`, `ErrorResponse`, `ErrorFormatter`, `ApiError` | the error types |
| `BaseServiceConfigSchema`, `ControlConfigSchema`, `ErrorsConfigSchema` | the zod schemas for the shared config and its `control` and `errors` fields |
| `BaseServiceConfig`, `ResolvedBaseServiceConfig`, `ControlConfig` | the config as written, the config once parsed, and the `control` field |
| `createConsoleLogger(name, options?)` | a `Logger` that writes through `console`, with no dependency |
| `inDomain(logger, domain, options?)` | a child logger whose records carry `domain`, in PascalCase, such as `Users`; `{ filter }` adds a `LogFilter` for its records and children, and with no filter it is the child it was before |
| `scoped(logger, scope, options?)` | a child logger whose records carry `scope`, in camelCase, such as `create`; `{ filter }` adds a `LogFilter` the same way |
| `withFilter(logger, filter)`, `compileFilter(filter)`, `stackFilters(parent, child)` | the filter engine: a logger that applies a `LogFilter`, the compiled form of a filter, and a child's rules stacked on its parent's |
| `applyFilter(compiled, fields)`, `applyToMessage(compiled, message)` | a compiled filter applied to a record's fields, or to its message |
| `explainFilter(filter, sample)`, `REDACTED` | the report that finds a rule matching nothing, and the text a redacted value is written as, `'[redacted]'` |
| `LogFilter`, `FilterRule`, `FilterAction`, `CompiledFilter` | the filter's types: its rules, a rule's action, and the compiled form |
| `TRACE_ID_FIELD`, `DOMAIN_FIELD`, `SCOPE_FIELD`, `STEP_FIELD`, `ENTRY_AT_FIELD` | the record field names the breadcrumb uses, and `entryAt`, the entry's start time; read them, never the literal strings |
| `LogBreadcrumb` | the breadcrumb fields a record may carry: trace id, domain, scope and step |
| `requestHeaderFilter(config?)`, `RequestLogConfigSchema`, `DEFAULT_REQUEST_HEADER_ALLOW`, `CREDENTIAL_HEADERS` | the request log's header filter, its zod schema, its default allow list, and the credential headers it always redacts |
| `RequestLogConfig` | the `requestLog` config's type |
| `Logger`, `LogLevel`, `LogSink`, `ConsoleLoggerOptions` | the logger contract the stack writes through |
| `Dependency`, `TypedDependency<T>`, `DependencyStatus`, `DepsMap`, `TypedClient<T>`, `ServicePlugin` | the shared types the adapters use |

## Requirements

Node.js 22 or later, or Bun. ESM only.

## Links

- [The stack's README](https://github.com/open-tomato/service#readme), with
  an Express service and an MCP server end to end
- [The Next.js recipe](https://github.com/open-tomato/service/blob/main/examples/next-hello/README.md),
  for a Next.js 16 app on the core and its logger
- [Changelog](https://github.com/open-tomato/service/blob/main/packages/service/CHANGELOG.md)
- [Issues](https://github.com/open-tomato/service/issues)

Licensed under Apache-2.0.
