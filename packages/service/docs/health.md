# health

`aggregateHealth` folds the statuses of a service's dependencies and
clients into one `HealthReport`: the overall `status`, whether the service
is `ready` for traffic, and each entry's own status by name.
`HEALTH_HTTP_STATUS` maps the overall status to 200 or 503.

It is synchronous and reads only what each entry already holds (`name`,
`status` and `required`), so dependencies and clients go in as they are.
It runs no check: a runner that runs checks hands it entries whose failing
marks already read `error`.

## status

The overall status is the worst one any entry gives, whether that entry is
required or not, so a dead peer still shows and a monitor can flag it.

| Entry status | Before start | After start |
|---|---|---|
| `running` | `ok` | `ok` |
| `starting`, `degraded`, `paused` | `degraded` | `degraded` |
| `stopped`, `stopping` | `degraded` | `error` |
| `error` | `error` | `error` |

Before start, a stopped entry counts as degraded, so a service that starts
on its first request still answers 200 to the probe that lets that request
through. When two entries share a name, the report keeps the worse status.

## ready

`ready` says whether the service should take traffic. Only the required
entries count. An entry is required unless its `required` is `false`: an
unset `required` counts, so the callers that pass plain `{ name, status }`
entries keep their behaviour. A caller that holds clients, whose
`required` unset means they do not count, passes them with
`required ?? false` filled in.

| Required entry status | Before start | After start |
|---|---|---|
| `running`, `starting`, `degraded`, `paused` | ready | ready |
| `stopped`, `stopping` | ready | not ready |
| `error` | not ready | not ready |

`ready` is false when any required entry says not ready, and whenever the
`stopping` option is set: a runtime that is `stopping` or `stopped` is not
ready whatever its entries read, so a load balancer stops sending before
the dependencies close. With no entries and not stopping, the service is
ready.

`paused`, `degraded` and `starting` keep it ready: a pause is an operator's
act through the control routes, and a half-open breaker reads `degraded`,
so counting it would hold readiness off for good once traffic stops
reaching the trial call. A caller that knows an entry in `starting` is the
retry of a failed start passes it as `error`, as `checkHealth()` and the
health runner do.

## Usage

```ts
import { aggregateHealth, HEALTH_HTTP_STATUS } from '@open-tomato/service';

const report = aggregateHealth([
  { name: 'db', status: 'running' },
  { name: 'auth', status: 'error', required: false },
], { started: true });
// { status: 'error', ready: true, dependencies: { db: 'running', auth: 'error' } }

console.log(HEALTH_HTTP_STATUS[report.status]); // 503

const draining = aggregateHealth([{ name: 'db', status: 'running' }], { started: true, stopping: true });
console.log(draining.ready); // false
```

## Tests

`src/health.test.ts` runs a table of every entry status before and after
the start, once for `status` and three times for `ready`: with `required`
unset, `true` and `false`. Further cases cover an unrequired entry in
`error` that leaves the service ready while `status` reads `error`, one
failing required entry among passing ones, two entries sharing a name, and
the `stopping` option set before and after the start, with no entries, and
set to `false`.
