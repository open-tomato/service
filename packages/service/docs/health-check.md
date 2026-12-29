# health-check

`createHealthCheck` builds a health runner over a service's dependencies
and clients. Its `run()` calls each entry's `check`, holds the verdict as a
failing mark, retries the start of a dependency in `error`, and answers the
entries in the shape `aggregateHealth` takes, with a marked entry read as
`error`. The runner reports what it found. Whether the service has started,
or is stopping, is the caller's to say when it builds the report.

A check's verdict lives only in the runner. It never changes an entry's own
`status`, which still moves only through its lifecycle, so `/health`, which
reads each entry's own status, never sees a verdict.

## Entries

Each entry is `{ kind, target }`. `kind` is `'dependency'` or `'client'`,
and it decides three things:

| | dependency | client |
|---|---|---|
| checked while | `running` | every status but `stopped` |
| start retried while | `error` | never |
| `required` unset reads | `true` | `false` |

A client is checked even with its breaker open or half-open: skipping it
there would let a required peer's readiness flap at every half-open. A
client's `error` is its breaker, so the runner never restarts one.

`run()` answers `{ name, status, required }` per entry, in entry order,
with `required` filled in by kind, so the answer can go straight into
`aggregateHealth`.

## Marks and log lines

A check that rejects, throws, or outlasts its timeout marks the entry
failing. A passing check clears the mark. The mark is read only while the
entry is in a status it is checked in: a marked dependency that a control
route pauses reads `paused`, and reads `error` again if it comes back to
`running` before a check clears the mark. A marked client reads `error`
whatever its breaker says, and once the mark clears, the breaker's own
state applies again.

Each change of the mark writes one line, never one per failing run:

- `warn` "dependency check failed", with `{ dependency }` and the error
  under `err`;
- `info` "dependency check recovered", with `{ dependency }`.

A check over a driver should throw the driver's fault code only, never its
message, which can carry the connection's address.

## Timeout

Each entry gets `timeoutMs` (default 2 000) from one `setTimeout`. When it
fires, the signal handed to `check` aborts, with the timeout error as its
reason, and the check counts as failed with that error. The entries run in
parallel, so a run answers within the timeout however many checks hang. A
check that honours the signal gives back what it holds, such as a pool
connection; one that ignores it keeps running, and its late result is
dropped.

The timer is cleared once the entry settles, and the runner uses no
interval timer: nothing runs between calls.

## Sharing runs

- Calls while a run is in flight share that run's promise.
- Calls less than `cacheMs` (default 5 000) after a run finished reuse its
  marks and run no check. Each entry's own status is still read at the
  call, so an entry stopped since the run reads `stopped`.
- `cacheMs: 0` runs on every call that finds no run in flight.

A monitor and a load balancer polling together cost at most one check per
entry per window.

## Start retry

A dependency in `error` has its `start()` called by the run, which makes it
at most once per cache window. A passing check never revives it: its
resource may not exist, so only a start that succeeds brings it back. When
the start succeeds the same run checks it, within the same timeout. A
successful retry logs `info` "dependency restarted by health check"; a
failed one logs `debug`, since it repeats every window while the resource
is down.

A start that outlasts the timeout is left running, and no later run starts
it again. Until it settles, the entry reads `error` while its own status is
`starting`: its last start failed, so a database that drops packets must
not turn the service ready. Give `onStart` a connect timeout of its own,
since a start that never settles is never retried. The runner knows only
the retries it made itself. A start someone else calls, such as a restart
through the control routes, reads its own `starting` and keeps the service
ready, even when it follows a restart that failed. Once a run sees the
dependency `running`, an older retry that still hangs is forgotten.

Call `run()` only while the service runs. Before the first start a lazy
service must stay lazy, and while it stops nothing should restart; in
those states, answer from each entry's own status. The runtime and the
adapters own that choice.

## A client's own check

`createHttpClient` serves `check` from its options alone. A client given
none reads `check` as `undefined`, so the runner never calls a `check`
method the wrapped SDK happens to have, and the entry reads its own status.

## Usage

```ts
import { aggregateHealth, createHealthCheck, HEALTH_HTTP_STATUS } from '@open-tomato/service';

const runner = createHealthCheck(
  [
    { kind: 'dependency', target: db },
    { kind: 'client', target: auth },
  ],
  { timeoutMs: 2_000, cacheMs: 5_000, logger },
);

const report = aggregateHealth(await runner.run(), { started: true });
const code = report.ready
  ? 200
  : 503;
console.log(code, HEALTH_HTTP_STATUS[report.status]);
```

`createHealthCheck` throws a `TypeError` when `entries` is not an array,
`timeoutMs` is not a finite number above 0, or `cacheMs` is not a finite
number of 0 or more.

## Tests

`src/health-check.test.ts` runs on fake timers. It covers the answer's
shape and `required` by kind; a rejecting check, a synchronous throw and a
passing one, with the log line for each change of the mark and none for a
repeat; a hanging check failing at its timeout, not a millisecond earlier,
with its signal aborted, two hanging checks taking one timeout, the 2 000
ms default, and no timer left behind; concurrent calls sharing a run, the
cache window and its 5 000 ms default, and a cached call reading the live
status; which statuses are checked for each kind; a real `createHttpClient`
held at `error` through half-open until its check passes; a marked
dependency read by its own status while paused; the start retry once per
window with a real `createDependency`, the check after a successful
restart, a hanging restart bounded by the timeout and read as `error`, on a
cached call too, until it settles or a run sees the dependency `running`, a
start the runner did not make read as `starting`, and a client never restarted; and the option checks.
