# read-side

Answers for the instance on `MONITOR_PORT`: is it up, what is it, and what do
its numbers say. It only reads. Each request shows the `Health` as it is at
that moment, and no request changes anything or reaches the service.

| Request | Answer |
|---|---|
| `GET /health` | `200` while the state is `up` and `503` in any other, with `{"state":"..."}` both times |
| `GET /status` | `200` and the JSON below |
| `GET /metrics` | `200` and the metrics below, in the Prometheus text format 0.0.4 |
| any other method on these three | `405` with `Allow: GET`, `HEAD` too |
| any other path | `404`, whatever the method |

A query is ignored. A path must match to the letter, so `/health/` is a `404`.
The `404` and the `405` have no body: the Bun of the base image, 1.3.14, would
send it in answer to a `HEAD` request too, where HTTP allows none.

The port is open on every interface and asks for no credential. The answers
hold the identity of the instance and its health, and nothing of the service's
environment, output or data.

## The status

| Key | Holds |
|---|---|
| `role` | `serve` or `mcp` |
| `instance`, `deploy`, `version` | the identity from the settings, `null` when unset |
| `state` | `starting`, `up`, `unhealthy` or `stopping` |
| `startedAt` | when the monitor started, as an ISO time |
| `readySeconds` | seconds from that start to the first ready answer, `null` until it comes |
| `lastResult` | the last check as `passed`, `status`, `error` and `time`, `null` before the first |

## The metrics

| Metric | Type | Value |
|---|---|---|
| `open_tomato_service_up` | gauge | 1 while the state is `up`, 0 in any other |
| `open_tomato_service_health_checks_total` | counter | the checks so far, one sample for each `result`: `success` and `failure` |
| `open_tomato_service_ready_seconds` | gauge | `readySeconds`, and the whole metric is left out until there is one |
| `open_tomato_service_info` | gauge | always 1, with the labels `role`, `instance`, `deploy` and `version` |

Both results are there from the start, at 0. An unset identity value is an
empty label, which Prometheus reads as a label that is not there. In a label
value a backslash, a double quote and a newline are escaped.

## Opening and closing

`openReadSide` resolves once the port is open, so the caller starts the
service only after it. A port that cannot be opened rejects with a
`SettingsError`, one line that names `MONITOR_PORT` and the port:

```text
MONITOR_PORT 3900 is already in use
```

An error of the server after that is ignored, because the read side must not
end a service that runs.

The function it resolves to closes the port and drops the clients that stay
connected after an answer, as a metrics scraper does, so that it waits for none
of them. Bun does not drop a client that has sent nothing yet. Such a client
delays neither the close nor the end of the process.

## Tests

`tests/read-side.test.ts` asks a real server on a free port, with a `Health`
the test drives. It covers `/health` in the four states, `/status` before and
after the first result, the refused paths and methods, a taken port, and a
close with a client that stays connected, halfway through
a second request.

The metrics are read by a strict parser written in the test. It takes the whole
body, line by line, and throws on anything it does not know. Broken bodies show
that it does. One case gives an identity value with a quote, a backslash and a
newline, and expects the same value back.
