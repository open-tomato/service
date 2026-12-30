# health

Holds what the monitor knows of its service, and the loop that finds it out.
`Health` is the state and the numbers, which the read endpoints show.
`startChecks` asks the service and records each answer in a `Health`. `ask` is
one request for a status, which the health command uses too, on the monitor's
own port.

## The states

| State | Means | Left by |
|---|---|---|
| `starting` | no ready answer yet, the migration included | a passed check, to `up` |
| `up` | the last check passed | a failed check, to `unhealthy` |
| `unhealthy` | the service was ready once, and the last check failed | a passed check, to `up` |
| `stopping` | the stop was asked for | nothing |

A failed check while `starting` is counted and leaves the state as it is.
`stop()` turns any state to `stopping`. From then on `record` does nothing, so
the last result and the counts stay as they were too.

`readySeconds` runs from the making of the `Health`, so the monitor makes it
first. It is measured apart from the wall clock, and set once: a service that
comes back from `unhealthy` does not change it.

## One check

A check is `GET http://localhost:<port>/health/ready`. It passes on `200` and
on nothing else. A redirect is an answer that is not `200`, and is not followed.

| What came back | `status` | `error` |
|---|---|---|
| any HTTP answer | its status | `null` |
| a refused or broken connection | `null` | the system's code, such as `ECONNREFUSED` |
| nothing within the time limit | `null` | `no answer within 5000 ms` |
| an end without a status, or no HTTP | `null` | `no HTTP answer` |

The status decides, as soon as it is read. The body is not looked at, but it is
read to its end within the same time limit, so the service does not see its
caller leave in the middle of an answer.

## Why it writes the request itself

The request goes over a plain `node:net` socket. In the Bun of the base image,
1.3.14, `fetch` and `node:http` both send a request for `localhost` to the
proxy that `HTTP_PROXY` names, and passing an empty proxy or an agent does not
stop them. A service behind an outgoing proxy would then never turn ready.
That Bun's `http.get` also emits no `error` when its signal aborts it, so a
check that timed out would never end.

In the image, Bun connects `localhost` over IPv4 only. A service that listens
on the IPv6 loopback address alone is not reached.

## The loop

The first check starts at once, so `startChecks` is called when the service is
started and not before. The next one starts 1 second after the start of the
last while the state is `starting`, and 15 seconds after it in every other
state. A check that took longer than that is followed at once. There is never
more than one check waiting for its answer.

The intervals and the time limit are options for tests, not settings of the
image.

No check starts once the `Health` is `stopping`, and an answer that comes then
is not recorded. The function `startChecks` returns ends the loop when the
service is gone: it drops an open check and clears the timers, which would
otherwise keep the monitor running until the next check.

## Tests

`tests/health.test.ts` drives the state by hand, and the loop against real
servers on free ports with intervals of a few milliseconds. The default
intervals and time limit are tested with a clock the test moves. It covers a
refused connection, several statuses that are not `200`, a redirect to a server
that would pass, an answer slower than the time limit and the same one within a
longer limit, a status line in two pieces, an end without an answer, slow
answers that never overlap, and a stop and an end with a check open.

One test runs the module under the local `bun` with a proxy in its environment
and expects the proxy to get no connection.
