# @open-tomato/service-base

The base image of every app on the `@open-tomato/service` stack: the Bun
runtime, a non-root user, a work folder for the app's data and the instance
monitor. An app's image starts from it, and the monitor is the command that
runs.

An image is a program on disk, and a container is that program running. One
base, started as two containers with different roles, gives two processes,
each with its own ports and its own logs.

The image is built from its release tag and is never published to npm. See
[Limits](#limits).

## What the image holds

| Part | Where | Notes |
|---|---|---|
| Bun 1.3.14, from `oven/bun:1.3.14-slim` | the base | the `BUN_VERSION` build argument sets it |
| The `bun` user | the container's user | runs the container |
| The work folder | `/app`, with an empty `/app/data` | both owned by `bun` |
| `service-monitor` and `service-health` | `/usr/local/bin` | owned by root |
| The monitor's code | `/opt/service-monitor` | owned by root |

The image holds no `@open-tomato` package: the app's lockfile picks their
versions, and a copy here would fight it.

## Process path and request path

The monitor is the service's parent. It starts the app's scripts, reads their
output and sees how they end. No request to the service passes through it: the
outside reaches the service's own port, and the monitor only asks that port
for its health.

```text
tini (PID 1, from `init: true`)
└─ service-monitor            port MONITOR_PORT
   └─ bun run db:migrate      serve role only, first
   └─ bun run serve | mcp     the service
```

## The three scripts

The monitor runs the scripts of the app's `package.json` as `bun run <script>`,
from the app's folder, `/app`.

| Script | Called by the role | Order |
|---|---|---|
| `db:migrate` | `serve` | first; `serve` starts only when it ends with 0 |
| `serve` | `serve` | after the migration |
| `mcp` | `mcp` | alone; the `mcp` role never migrates |

The `mcp` role also sets `MCP_TRANSPORT=http` for its script.

The role is the container's command. It is `serve` by default, so a container
started with `mcp` as its command runs the other role:

```sh
docker run <image> mcp
```

## A Dockerfile

The lightest app starts from the base and copies its folder in:

```dockerfile
FROM registry.example.com/open-tomato/service-base:1.0.0
COPY . .
```

`registry.example.com` stands for the registry the base is pushed to. The
folder must hold the app's `package.json` with the three scripts, and the code
those scripts need. The base installs nothing, so dependencies come in the copy
or are bundled into it before the image is built.

The app's service listens on `PORT` (or `HEALTH_PORT` for `mcp`), and never on
`MONITOR_PORT`. The image declares no port, so Docker publishes none.

## Ports

| Variable | Port | Listens | Default |
|---|---|---|---|
| `MONITOR_PORT` | the monitor's endpoints | the monitor | 3900 |
| `PORT` | the service of the `serve` role | the service | 3000 |
| `HEALTH_PORT` | the service of the `mcp` role | the service | 3001 |

Port 3900 is reserved for the monitor. The image sets `MONITOR_PORT=3900`, and
the app must not listen on that port. A service given 3900 is never ready,
because the monitor's own endpoints hold it.

A `MONITOR_PORT` that is no whole number from 1 to 65535, or that is in use,
stops the monitor with one line on stderr naming the variable.

## The endpoints

The endpoints are on `MONITOR_PORT`, on every interface, and need no credential.
They answer `GET` only: another method gets `405` with `Allow: GET`, and another
path gets `404`. A query is ignored. They show the instance's identity and
health, and nothing of the service's data.

| Path | Answer |
|---|---|
| `/health` | `200` while the state is `up`, `503` in any other, with `{"state":"..."}` both times |
| `/status` | `200` and JSON, below |
| `/metrics` | `200` and Prometheus text, format 0.0.4 |

`/status` has these keys:

| Key | Holds |
|---|---|
| `role` | `serve` or `mcp` |
| `instance`, `deploy`, `version` | the identity from the variables, `null` when unset |
| `state` | the state, below |
| `startedAt` | when the monitor started, as an ISO time |
| `readySeconds` | seconds from that start to the first ready answer, `null` until it comes |
| `lastResult` | the last check as `passed`, `status`, `error` and `time`, `null` before the first |

`/metrics` has these:

| Metric | Type | Value |
|---|---|---|
| `open_tomato_service_up` | gauge | 1 while the state is `up`, 0 in any other |
| `open_tomato_service_health_checks_total` | counter | the checks so far, by `result`: `success` and `failure` |
| `open_tomato_service_ready_seconds` | gauge | `readySeconds`; absent until the first ready answer |
| `open_tomato_service_info` | gauge | always 1, with the labels `role`, `instance`, `deploy` and `version` |

## The four states

| State | Meaning | Left by |
|---|---|---|
| `starting` | no ready answer yet, the migration included | a passed check, to `up` |
| `up` | the last check passed | a failed check, to `unhealthy` |
| `unhealthy` | the service was ready, and the last check failed | a passed check, to `up` |
| `stopping` | a stop was asked for | nothing: it is final |

A failed check while `starting` is counted, and the state stays `starting`.

The monitor checks the service with `GET /health/ready` on the service's port.
A check passes on `200` alone, and gives up after 5 seconds. The checks start
with the service, not the migration: one runs every second while `starting`, and
every 15 seconds in the other states. Docker's health check reads the monitor's
`/health`, which is `200` only in `up`.

## The crash record

When a script ends on its own, the monitor writes one JSON line on stderr, after
the script's last output. It is not written for a script that ended after a
stop, or for a migration that ended with 0:

```json
{"level":50,"time":1767000000000,"domain":"Monitor","role":"serve","instance":"example-1","deploy":"example-deploy","version":"1.0.0","phase":"run","exitCode":3,"signal":null,"uptimeMs":4210,"stderr":["boom"],"msg":"`bun run serve` ended with code 3"}
```

| Key | Holds |
|---|---|
| `level`, `time`, `domain` | 50, the time in milliseconds, `Monitor` |
| `role`, `instance`, `deploy`, `version` | the identity, `null` when unset |
| `phase` | `migrate` or `run` |
| `exitCode`, `signal` | how the script ended; one of them is `null` |
| `uptimeMs` | how long that script ran |
| `stderr` | the last 50 lines of stderr |
| `msg` | the same end in words |

A failed migration gives phase `migrate`, and `serve` never starts. The monitor
never restarts a script: Docker's restart policy does, and its restart count is
the record of retries.

The monitor exits with the code of the script that ended last: 1 when a signal
ended the script or it could not be started, and 0 when a stop came before the
first script.

## The variables

| Variable | Read by | Default | Used for |
|---|---|---|---|
| `PORT` | the `serve` role | 3000 | the port the health check asks |
| `HEALTH_PORT` | the `mcp` role | 3001 | the same, for the `mcp` role |
| `MONITOR_PORT` | the monitor and `service-health` | 3900 | the monitor's endpoints |
| `INSTANCE_ID` | the monitor | `null` | `instance` in `/status`, `/metrics` and the crash record |
| `DEPLOY_ID` | the monitor | `null` | `deploy`, in the same places |
| `SERVICE_VERSION` | the monitor | `null` | `version`, in the same places |

Surrounding spaces are dropped. A `PORT` or `HEALTH_PORT` that is no port is
replaced by its default without a message. A `MONITOR_PORT` that is no port
stops the monitor instead. The image sets `NODE_ENV=production`.

## Limits

- **The port and the path are fixed.** The monitor asks the port in `PORT` for
  `serve`, or `HEALTH_PORT` for `mcp`, and always the path `/health/ready`. A
  port set only in the app's code is not seen, so the port goes in the
  variable. The health path is not a setting: the app serves `/health/ready`.
  The monitor's `/health` is its own endpoint on `MONITOR_PORT`, and is not the
  service's.
- **A taken service port leaves the instance not ready.** When its port is
  taken, `service-express` and `service-mcp` move to another free port, unless
  `PORT_STRICT` or `HEALTH_PORT_STRICT` is `true` or `1`. The monitor still asks
  the port it read, so the instance stays `starting`. Only another process
  answering `200` on that port would make it ready. Set the strict variable to
  make the service fail instead.
- **No setting turns the monitor off.** Its files belong to root, not to `bun`.
  An image that replaces `ENTRYPOINT` is outside that promise.
- **Advised: `init: true` and a longer stop grace period.** The service drains
  on `SIGTERM` for `shutdown.drainTimeout`, 10 seconds by default. Docker's
  default grace is 10 seconds too, so a stop would cut the drain short. Give
  the container a stop grace period longer than the drain: 30 seconds for the
  default. `init: true` runs tini as PID 1, which passes signals on and reaps
  the processes left behind.
- **The image is not on npm.** `service-deploy` builds it from its release tag,
  `@open-tomato/service-base@<version>`, and `scripts/publish-package.ts` skips
  every package under `images/`.
