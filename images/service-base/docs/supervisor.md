# supervisor

Runs an instance from its start to its end. It starts the app's scripts as its
own children, and puts the other modules to work around them: it opens the read
side, copies the output, checks the health, passes a stop on and records a
crash.

`supervise` takes everything from its caller: the role, the app's folder, the
environment, the monitor's two streams and what emits the signals. It ends no
process but its children. It resolves to the code the monitor is to exit with.

## The order of a start

1. The settings are read. A bad one rejects with a `SettingsError`.
2. `SIGTERM` and `SIGINT` are listened for.
3. `MONITOR_PORT` is opened. A port that cannot be rejects with a
   `SettingsError`, and no child was started.
4. The first script of the role starts.

| Role | Runs | Phase |
|---|---|---|
| `serve` | `bun run db:migrate`, and when it ends with 0, `bun run serve` | `migrate`, then `run` |
| `mcp` | `bun run mcp`, with `MCP_TRANSPORT` set to `http` whatever it was | `run` |

The children get the monitor's environment and no stdin. The health checks
begin with the phase `run`, so a migration is never asked for its health.

## How it ends

The monitor's code is that of the last child, or 1 when a signal ended the
child or it could not be started. A child is never started again.

| What happened | Crash record | Code |
|---|---|---|
| the service ended by itself, with code 0 too | yes, phase `run` | its own |
| the migration ended by itself with another code than 0 | yes, phase `migrate`, and `serve` never starts | its own |
| a signal nobody sent through the monitor ended the child | yes, with the signal | 1 |
| `bun` could not be started | yes, with the reason in `msg` | 1 |
| the child ended after a stop | no | its own, or 1 for a signal |
| the stop came before the first child | no | 0 |

What counts is whether the stop was asked for when the child ended. A stop that
comes later, while the last output is copied, does not hide a crash. It does
keep `serve` from starting after a migration that ended with 0.

## The stop

`SIGTERM` and `SIGINT` both turn the state to `stopping` and go to the running
child, the migration included. The monitor then waits for the child as long as
it takes, and leaves the limit to whoever stops the container.

Each of the two signals is passed on once. In the Bun of the base image,
1.3.14, `bun run` hands the first `SIGTERM` to the script and dies of the
second one, while the script is still draining. The monitor would then exit in
the middle of the drain, and the container with it. The other signal of the two
is safe to pass on, and is.

## The crash record

One JSON line on stderr, after all of the child's output, in the shape of a
`service-logger` line:

| Key | Holds |
|---|---|
| `level`, `time`, `domain` | 50, the time in milliseconds, `Monitor` |
| `role`, `instance`, `deploy`, `version` | the identity from the settings, `null` when unset |
| `phase` | `migrate` or `run` |
| `exitCode`, `signal` | how the child ended, `null` for the one that does not apply, and for both when it never started |
| `uptimeMs` | milliseconds that child ran, the migration before it not counted |
| `stderr` | the last 50 lines of stderr, as an array |
| `msg` | the same end in words, such as `` `bun run serve` ended with code 3 `` |

The lines are those of the whole instance. When the service printed fewer than
50, the first ones are from the migration. `bun run` prints lines of its own on
stderr, the command it runs and how that ended, and they are among them.

## A process left behind

A child can leave a process behind that holds its output open. The monitor does
not wait for it: 500 ms after the child's end it closes its side of both
streams, and what was read by then is kept. The same limit holds after a
migration, so a process one leaves behind can no longer write to the log.

The limit is also the time a slow reader of the monitor's own output has to
take the child's last lines. What it has not taken by then is lost.

## Tests

`tests/supervisor.test.ts` runs real `bun run` children in temporary app
folders. It covers both roles, a taken port, a child that ends with 3, with 0
and by a signal, a `bun` that is not there, a folder the system refuses, a
failing migration, a stop in each phase and before the first child, a second
signal of each kind, and a child that leaves a process behind, with a stop
before and after its end.

The signals of most cases are emitted by the test. Two cases run the module in
a `bun` process of its own, where they are real, and where a timer or a port
left open would keep the process from ending.
